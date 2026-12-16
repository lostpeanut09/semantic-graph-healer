/**
 * Ollama route family over the injected transport: `GET /api/tags` probe,
 * batch `POST /api/embed` (never the deprecated `/api/embeddings`), and
 * `POST /api/chat` with `stream:false` always (the Ollama default streams
 * NDJSON, which `requestUrl` cannot parse). Every response is Zod-parsed at
 * the boundary and every failure returns a typed `Result` — never a throw.
 * Authorization is resolved per call from the injected keychain dep and sent
 * only to the configured endpoint; headers are never logged.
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

const tagsSchema = z.object({ models: z.optional(z.array(z.object({ name: z.string() }))) });
const embedSchema = z.object({ embeddings: z.array(z.array(z.number())) });
const chatSchema = z.object({
	model: z.optional(z.string()),
	message: z.object({ content: z.string() }),
	prompt_eval_count: z.optional(z.number()),
	eval_count: z.optional(z.number()),
});

/** Injected collaborators for {@link OllamaAdapter}. */
export interface OllamaAdapterDeps {
	transport: AiTransport;
	endpoint: string;
	model: string;
	apiKeySecretId?: string;
	getApiKey?: (secretId: string) => Promise<string | null>;
	/** Probe-leg budget (ms); clamped, absent uses the 10000 ms default. */
	probeTimeoutMs?: number;
}

/** The two pinned wire failure messages (never carry headers or key material). */
const UNAVAILABLE_REASON = 'unavailable: provider request failed';
const MALFORMED = 'malformed provider response';

/**
 * Ollama wire-family port (`/api/tags` probe, `/api/embed`, `/api/chat`):
 * probe-gated, Zod-parsed at the boundary, typed failures only, and
 * authorization resolved per call from the injected keychain dep.
 */
export class OllamaAdapter implements AiProviderPort {
	readonly modelId: string;
	protected readonly endpoint: string;
	protected probeState: 'unknown' | 'ok' | 'failed' = 'unknown';
	protected probePromise: Promise<void> | null = null;
	/** Bumped whenever a probe leg is superseded/timed out; stale legs stop mutating state. */
	protected probeGeneration = 0;
	protected probeModels: string[] = [];
	protected probeReason: string | undefined;

	constructor(protected readonly deps: OllamaAdapterDeps) {
		this.modelId = deps.model;
		this.endpoint = deps.endpoint.replace(/\/+$/, '');
	}

	protected async authHeaders(): Promise<Record<string, string>> {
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

	protected unavailable(): AiError {
		return { kind: 'unavailable', reason: this.probeReason ?? UNAVAILABLE_REASON };
	}

	/** Probe path for this wire family (the OpenAI-compatible subclass overrides it). */
	protected probePath(): string {
		return '/api/tags';
	}

	/** Parses a probe body into model ids, or null when the shape is wrong. */
	protected parseProbeModels(json: unknown): string[] | null {
		const parsed = tagsSchema.safeParse(json);
		return parsed.success ? (parsed.data.models ?? []).map((m) => m.name) : null;
	}

	/**
	 * Runs the probe once (success memoized; failure re-probes next call)
	 * and records its outcome. The leg races the probe budget: a hung
	 * transport resolves `failed` inside the budget instead of wedging
	 * every caller, and the generation bump keeps the late leg from
	 * overwriting that verdict.
	 */
	protected ensureProbe(): Promise<void> {
		if (this.probeState !== 'unknown') return Promise.resolve();
		if (this.probePromise !== null) return this.probePromise;
		const generation = ++this.probeGeneration;
		const current = (): boolean => generation === this.probeGeneration;
		const work = (async (): Promise<void> => {
			try {
				const res = await this.deps.transport({
					url: `${this.endpoint}${this.probePath()}`,
					method: 'GET',
					headers: await this.authHeaders(),
				});
				if (!current()) return;
				if (res.status < 200 || res.status >= 300) {
					this.probeState = 'failed';
					this.probeReason = UNAVAILABLE_REASON;
					return;
				}
				const models = this.parseProbeModels(res.json);
				if (models === null) {
					this.probeState = 'failed';
					this.probeReason = MALFORMED;
					return;
				}
				this.probeModels = models;
				this.probeState = 'ok';
			} catch {
				if (!current()) return;
				this.probeState = 'failed';
				this.probeReason = UNAVAILABLE_REASON;
			}
		})();
		let probePromise!: Promise<void>;
		probePromise = (async (): Promise<void> => {
			const raced = await raceWithTimeout(work, clampBudgetMs(this.deps.probeTimeoutMs, 10000));
			if (!current()) return;
			if (!raced.ok) {
				this.probeState = 'failed';
				this.probeReason = UNAVAILABLE_REASON;
				// Invalidate the still-running leg so its late settle is ignored.
				this.probeGeneration += 1;
			}
			if (this.probeState === 'failed') {
				// Failure is NOT memoized: a provider that was merely not
				// started yet re-probes on the next call instead of staying
				// down for the session. The reason survives for callers
				// already awaiting this leg.
				this.probeState = 'unknown';
				if (this.probePromise === probePromise) this.probePromise = null;
			}
		})();
		this.probePromise = probePromise;
		return probePromise;
	}

	/**
	 * Typed reason when a successful probe listed models but not the
	 * configured one (a typo'd model must read unavailable, not succeed
	 * into per-call 404s). An empty list proves nothing and is tolerated.
	 */
	protected missingModelReason(): string | undefined {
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
		return { embed: true, chat: true, decide: false, models: [...this.probeModels] };
	}

	/**
	 * Converts wire vectors to typed arrays, or null when the batch is
	 * malformed: any non-finite entry, any empty vector, or mixed
	 * dimensions within the batch (a length-0 or ragged row must never
	 * reach the cache as a usable vector).
	 */
	protected toVectors(embeddings: readonly (readonly number[])[]): Float32Array[] | null {
		const vectors: Float32Array[] = [];
		let dims: number | undefined;
		for (const embedding of embeddings) {
			if (embedding.length === 0) return null;
			dims ??= embedding.length;
			if (embedding.length !== dims) return null;
			if (!embedding.every((n) => Number.isFinite(n))) return null;
			vectors.push(Float32Array.from(embedding));
		}
		return vectors;
	}

	protected async post(path: string, body: unknown): Promise<Result<unknown, AiError>> {
		let res: Awaited<ReturnType<AiTransport>>;
		try {
			res = await this.deps.transport({
				url: `${this.endpoint}${path}`,
				method: 'POST',
				headers: await this.authHeaders(),
				body: JSON.stringify(body),
			});
		} catch {
			return errAi({ kind: 'transport', message: 'provider request failed' });
		}
		if (res.status < 200 || res.status >= 300) {
			return errAi({ kind: 'http', status: res.status, message: `provider responded ${res.status}` });
		}
		return okAi(res.json);
	}

	async embed(texts: readonly string[]): Promise<Result<readonly Float32Array[], AiError>> {
		await this.ensureProbe();
		if (this.probeState !== 'ok') return errAi(this.unavailable());
		const missing = this.missingModelReason();
		if (missing !== undefined) return errAi({ kind: 'unavailable', reason: missing });
		if (texts.length === 0) return okAi([]);
		const res = await this.post('/api/embed', { model: this.modelId, input: [...texts] });
		if (!res.ok) return res;
		const parsed = embedSchema.safeParse(res.value);
		if (!parsed.success || parsed.data.embeddings.length !== texts.length) {
			return errAi({ kind: 'malformed', message: MALFORMED });
		}
		const vectors = this.toVectors(parsed.data.embeddings);
		if (vectors === null) return errAi({ kind: 'malformed', message: MALFORMED });
		return okAi(vectors);
	}

	async chat(req: TribunalChatRequest): Promise<Result<ChatResult, AiError>> {
		await this.ensureProbe();
		if (this.probeState !== 'ok') return errAi(this.unavailable());
		const missing = this.missingModelReason();
		if (missing !== undefined) return errAi({ kind: 'unavailable', reason: missing });
		const res = await this.post('/api/chat', {
			model: this.modelId,
			stream: false,
			messages: [{ role: 'user', content: req.prompt }],
		});
		if (!res.ok) return res;
		const parsed = chatSchema.safeParse(res.value);
		if (!parsed.success) return errAi({ kind: 'malformed', message: MALFORMED });
		const result: ChatResult = {
			text: parsed.data.message.content,
			model: parsed.data.model ?? this.modelId,
			...(parsed.data.prompt_eval_count === undefined
				? {}
				: { promptTokens: parsed.data.prompt_eval_count }),
			...(parsed.data.eval_count === undefined ? {} : { completionTokens: parsed.data.eval_count }),
		};
		return okAi(result);
	}

	async decide(_req: System1Request): Promise<Result<System1Decision | null, AiError>> {
		// The Ollama family has no System-1 surface: abstain, never coerce.
		return okAi(null);
	}
}
