/**
 * System-1 route family over the Jev-compatible surface: `POST /v1/systemone`
 * for typed decisions and a `GET /v1/models` capability probe. This is the
 * decide-only slice of the provider port — embed/chat are typed unavailable
 * here. Probabilities are explicitly uncalibrated upstream, so the adapter
 * is advisory only: abstention and every failure read as `null` through
 * {@link decideAdvisory}, never as a coerced 0.5, and no code path in this
 * module lets a probability flip a gate. Every response is Zod-parsed at
 * the boundary and every failure returns a typed `Result` — never a throw.
 * Authorization resolves per call from the injected keychain dep and is
 * sent only to the configured endpoint; headers are never logged.
 */
import * as z from 'zod/mini';
import type { Result } from '../model/errors';
import {
	clampBudgetMs,
	errAi,
	okAi,
	raceWithTimeout,
	type AiCapabilities,
	type AiError,
	type AiProviderPort,
	type AiTransport,
	type ChatResult,
	type System1Decision,
	type System1Request,
	type TribunalChatRequest,
} from './port';

/** The two pinned wire failure messages (never carry headers or key material). */
const UNAVAILABLE_REASON = 'unavailable: provider request failed';
const MALFORMED = 'malformed provider response';
const ROUTE_UNAVAILABLE_REASON = 'unavailable: decide-only route';

/** Defaults applied when the settings-like leaves are absent or blank. */
const DEFAULT_ENDPOINT = 'http://127.0.0.1:8017';
const DEFAULT_MODEL = 'rizzo-latest';
const DEFAULT_TIMEOUT_MS = 10000;

/** Probability maps must sum to 1 within this tolerance or the reply is malformed. */
const PROBABILITY_SUM_TOLERANCE = 0.01;

/** Statuses that read as abstention (directly, or per answer) — both spellings seen in the wild. */
const ABSTAIN_STATUSES = new Set([
	'insufficient_evidence',
	'insufficient-evidence',
	'insufficient evidence',
	'uncertain',
	'out_of_range',
]);

const modelsSchema = z.object({ data: z.optional(z.array(z.object({ id: z.string() }))) });
const probabilityMapSchema = z.record(z.string(), z.number());
const noulAnswerSchema = z.object({
	type: z.literal('noul'),
	noul: z.number(),
	status: z.optional(z.string()),
});
const choiceAnswerSchema = z.object({
	type: z.literal('choice'),
	choice: z.string(),
	probabilities: probabilityMapSchema,
	confidence: z.optional(z.number()),
	status: z.optional(z.string()),
});
const scoreAnswerSchema = z.object({
	type: z.literal('score'),
	score: z.string(),
	legend: z.array(z.string()),
	probabilities: probabilityMapSchema,
	confidence: z.optional(z.number()),
	status: z.optional(z.string()),
});
const answerSchema = z.union([noulAnswerSchema, choiceAnswerSchema, scoreAnswerSchema]);
const responseSchema = z.object({
	model: z.optional(z.string()),
	status: z.optional(z.string()),
	answers: z.record(z.string(), z.unknown()),
});

/** One normalized answer at the adapter boundary (wire extras stripped). */
type NormalizedAnswer =
	| { type: 'noul'; noul: number }
	| {
			type: 'choice';
			choice: string;
			probabilities: Record<string, number>;
			confidence?: number;
	  }
	| {
			type: 'score';
			score: string;
			legend: string[];
			probabilities: Record<string, number>;
			confidence?: number;
	  };

/** Injected collaborators for {@link System1Adapter}. */
export interface System1AdapterDeps {
	transport: AiTransport;
	endpoint: string;
	model: string;
	timeoutMs?: number;
	apiKeySecretId?: string;
	getApiKey?: (secretId: string) => Promise<string | null>;
}

/** The settings leaves the System-1 construction reads (ids only, never secret values). */
export interface System1SettingsLike {
	system1Enabled: boolean;
	system1Endpoint?: string;
	system1Model?: string;
	system1TimeoutMs?: number;
	/** System-1's own secret reference; empty/absent sends no Authorization header. */
	system1ApiKeySecretId?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isAbstainStatus(value: unknown): boolean {
	return typeof value === 'string' && ABSTAIN_STATUSES.has(value);
}

function isProbability(value: number): boolean {
	return Number.isFinite(value) && value >= 0 && value <= 1;
}

/**
 * Whether a schema-rejected answer simply carries no probability evidence
 * (abstention) rather than malformed evidence. Present-but-invalid fields
 * stay malformed; only absent probability fields abstain.
 */
function missingProbabilityFields(raw: unknown): boolean {
	if (!isRecord(raw)) return false;
	if (raw['type'] === 'noul') return raw['noul'] === undefined;
	if (raw['type'] === 'choice' || raw['type'] === 'score') return raw['probabilities'] === undefined;
	return raw['noul'] === undefined && raw['probabilities'] === undefined;
}

/** Validates a probability map: non-empty, every value in [0,1], sum within tolerance of 1. */
function probMapIsValid(probabilities: Record<string, number>): boolean {
	const values = Object.values(probabilities);
	if (values.length === 0) return false;
	if (!values.every(isProbability)) return false;
	const sum = values.reduce((total, value) => total + value, 0);
	return Math.abs(sum - 1) <= PROBABILITY_SUM_TOLERANCE;
}

/**
 * Normalizes one raw response body into a typed decision, `ok(null)` on
 * abstention (top-level or per-answer abstain status, or missing probability
 * fields), and a typed malformed error on any invalid evidence.
 */
function normalizeResponse(json: unknown): Result<System1Decision | null, AiError> {
	if (isRecord(json) && isAbstainStatus(json['status'])) return okAi(null);
	const parsed = responseSchema.safeParse(json);
	if (!parsed.success) return errAi({ kind: 'malformed', message: MALFORMED });
	if (isAbstainStatus(parsed.data.status)) return okAi(null);

	const entries = Object.entries(parsed.data.answers);
	if (entries.length === 0) return okAi(null);

	const answers: Record<string, unknown> = {};
	for (const [id, raw] of entries) {
		if (isRecord(raw) && isAbstainStatus(raw['status'])) return okAi(null);
		const answer = answerSchema.safeParse(raw);
		if (!answer.success) {
			if (missingProbabilityFields(raw)) return okAi(null);
			return errAi({ kind: 'malformed', message: MALFORMED });
		}
		const data = answer.data;
		if (data.type === 'noul') {
			if (!isProbability(data.noul)) return errAi({ kind: 'malformed', message: MALFORMED });
			const normalized: NormalizedAnswer = { type: 'noul', noul: data.noul };
			answers[id] = normalized;
			continue;
		}
		if (!probMapIsValid(data.probabilities)) {
			return errAi({ kind: 'malformed', message: MALFORMED });
		}
		if (data.confidence !== undefined && !isProbability(data.confidence)) {
			return errAi({ kind: 'malformed', message: MALFORMED });
		}
		if (data.type === 'choice') {
			const normalized: NormalizedAnswer = {
				type: 'choice',
				choice: data.choice,
				probabilities: data.probabilities,
				...(data.confidence === undefined ? {} : { confidence: data.confidence }),
			};
			answers[id] = normalized;
			continue;
		}
		if (data.legend.length === 0) return errAi({ kind: 'malformed', message: MALFORMED });
		const normalized: NormalizedAnswer = {
			type: 'score',
			score: data.score,
			legend: data.legend,
			probabilities: data.probabilities,
			...(data.confidence === undefined ? {} : { confidence: data.confidence }),
		};
		answers[id] = normalized;
	}
	return okAi({ answers, status: parsed.data.status ?? 'ok' });
}

/** The Jev-compatible decide route: probe-gated, timeout-raced, never throws. */
export class System1Adapter implements AiProviderPort {
	readonly modelId: string;
	private readonly endpoint: string;
	private readonly timeoutMs: number;
	private probeState: 'unknown' | 'ok' | 'failed' = 'unknown';
	private probePromise: Promise<void> | null = null;
	/** Bumped whenever a probe leg is timed out; stale legs stop mutating state. */
	private probeGeneration = 0;
	private probeModels: string[] = [];
	private probeReason: string | undefined;

	constructor(private readonly deps: System1AdapterDeps) {
		this.modelId = deps.model;
		this.endpoint = deps.endpoint.replace(/\/+$/, '');
		this.timeoutMs = clampBudgetMs(deps.timeoutMs, DEFAULT_TIMEOUT_MS);
	}

	private async authHeaders(): Promise<Record<string, string>> {
		const headers: Record<string, string> = { 'Content-Type': 'application/json' };
		const secretId = this.deps.apiKeySecretId;
		if (secretId !== undefined && secretId !== '' && this.deps.getApiKey !== undefined) {
			let key: string | null = null;
			try {
				key = await this.deps.getApiKey(secretId);
			} catch {
				key = null;
			}
			if (key !== null && key !== '') headers['Authorization'] = `Bearer ${key}`;
		}
		return headers;
	}

	private unavailable(): AiError {
		return { kind: 'unavailable', reason: this.probeReason ?? UNAVAILABLE_REASON };
	}

	/**
	 * Runs the `GET /v1/models` probe once (success memoized; failure
	 * re-probes next call). The leg races the route budget: a hung
	 * transport resolves `failed` inside the budget, and the generation
	 * bump keeps the late leg from overwriting that verdict.
	 */
	private ensureProbe(): Promise<void> {
		if (this.probeState !== 'unknown') return Promise.resolve();
		if (this.probePromise !== null) return this.probePromise;
		const generation = ++this.probeGeneration;
		const current = (): boolean => generation === this.probeGeneration;
		const work = (async (): Promise<void> => {
			try {
				const res = await this.deps.transport({
					url: `${this.endpoint}/v1/models`,
					method: 'GET',
					headers: await this.authHeaders(),
				});
				if (!current()) return;
				if (res.status < 200 || res.status >= 300) {
					this.probeState = 'failed';
					this.probeReason = UNAVAILABLE_REASON;
					return;
				}
				const parsed = modelsSchema.safeParse(res.json);
				if (!parsed.success) {
					this.probeState = 'failed';
					this.probeReason = MALFORMED;
					return;
				}
				this.probeModels = (parsed.data.data ?? []).map((m) => m.id);
				this.probeState = 'ok';
			} catch {
				if (!current()) return;
				this.probeState = 'failed';
				this.probeReason = UNAVAILABLE_REASON;
			}
		})();
		let probePromise!: Promise<void>;
		probePromise = (async (): Promise<void> => {
			const raced = await raceWithTimeout(work, this.timeoutMs);
			if (!current()) return;
			if (!raced.ok) {
				this.probeState = 'failed';
				this.probeReason = UNAVAILABLE_REASON;
				this.probeGeneration += 1;
			}
			if (this.probeState === 'failed') {
				// Failure is NOT memoized: the next call re-probes instead of
				// staying down for the session. The reason survives for
				// callers already awaiting this leg.
				this.probeState = 'unknown';
				if (this.probePromise === probePromise) this.probePromise = null;
			}
		})();
		this.probePromise = probePromise;
		return probePromise;
	}

	/**
	 * Typed reason when a successful probe listed models but not the
	 * configured one. An empty list proves nothing and is tolerated.
	 */
	private missingModelReason(): string | undefined {
		if (this.probeModels.length === 0 || this.modelId === '') return undefined;
		return this.probeModels.includes(this.modelId)
			? undefined
			: `model not found: ${this.modelId}`;
	}

	async capabilities(): Promise<AiCapabilities> {
		await this.ensureProbe();
		if (this.probeState !== 'ok') {
			return {
				embed: false,
				chat: false,
				decide: false,
				models: [],
				reason: this.probeReason ?? UNAVAILABLE_REASON,
			};
		}
		const missing = this.missingModelReason();
		if (missing !== undefined) {
			return { embed: false, chat: false, decide: false, models: [...this.probeModels], reason: missing };
		}
		return { embed: false, chat: false, decide: true, models: [...this.probeModels] };
	}

	private async postDecide(req: System1Request): Promise<Result<System1Decision | null, AiError>> {
		let res: Awaited<ReturnType<AiTransport>>;
		try {
			res = await this.deps.transport({
				url: `${this.endpoint}/v1/systemone`,
				method: 'POST',
				headers: await this.authHeaders(),
				body: JSON.stringify({ state: req.state, model: this.modelId, questions: req.questions }),
			});
		} catch {
			return errAi({ kind: 'transport', message: 'provider request failed' });
		}
		if (res.status < 200 || res.status >= 300) {
			return errAi({ kind: 'http', status: res.status, message: `provider responded ${res.status}` });
		}
		return normalizeResponse(res.json);
	}

	async decide(req: System1Request): Promise<Result<System1Decision | null, AiError>> {
		// Probe plus POST race as ONE unit inside the route budget: neither
		// leg can wedge the caller past the total.
		const work = async (): Promise<Result<System1Decision | null, AiError>> => {
			await this.ensureProbe();
			if (this.probeState !== 'ok') return errAi(this.unavailable());
			const missing = this.missingModelReason();
			if (missing !== undefined) return errAi({ kind: 'unavailable', reason: missing });
			return this.postDecide(req);
		};
		const raced = await raceWithTimeout(work(), this.timeoutMs);
		return raced.ok ? raced.value : raced;
	}

	async embed(_texts: readonly string[]): Promise<Result<readonly Float32Array[], AiError>> {
		return errAi({ kind: 'unavailable', reason: ROUTE_UNAVAILABLE_REASON });
	}

	async chat(_req: TribunalChatRequest): Promise<Result<ChatResult, AiError>> {
		return errAi({ kind: 'unavailable', reason: ROUTE_UNAVAILABLE_REASON });
	}
}

/**
 * Advisory wrapper over any port's decide route: the typed decision on
 * success, strict `null` on abstention, any typed failure, or a throwing
 * port. Callers fall back to deterministic scoring on `null` — this never
 * fabricates a probability.
 */
export async function decideAdvisory(
	port: AiProviderPort,
	req: System1Request,
): Promise<System1Decision | null> {
	try {
		const result = await port.decide(req);
		return result.ok ? result.value : null;
	} catch {
		return null;
	}
}

/**
 * Builds the System-1 port from settings-like leaves: an adapter exactly
 * when `system1Enabled` is true (default false), `null` otherwise. Blank
 * endpoint/model leaves fall back to the schema defaults; the timeout is
 * clamped to the pinned budget bounds with the 10000 ms default.
 */
export function buildSystem1Port(
	settings: System1SettingsLike,
	transport: AiTransport,
	getApiKey?: (secretId: string) => Promise<string | null>,
): System1Adapter | null {
	if (settings.system1Enabled !== true) return null;
	const endpoint = settings.system1Endpoint?.trim() ? settings.system1Endpoint.trim() : DEFAULT_ENDPOINT;
	const model = settings.system1Model?.trim() ? settings.system1Model.trim() : DEFAULT_MODEL;
	return new System1Adapter({
		transport,
		endpoint,
		model,
		...(settings.system1TimeoutMs === undefined ? {} : { timeoutMs: settings.system1TimeoutMs }),
		// Only System-1's own reference: the primary provider's key id is
		// never consulted here, so it cannot leak to a foreign endpoint.
		...(settings.system1ApiKeySecretId === undefined
			? {}
			: { apiKeySecretId: settings.system1ApiKeySecretId }),
		...(getApiKey === undefined ? {} : { getApiKey }),
	});
}
