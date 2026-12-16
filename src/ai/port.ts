/**
 * The provider port every AI route consumes: async `Result` methods behind
 * one injected transport, never a throw across the boundary. Production
 * wraps Obsidian `requestUrl` (throw:false); tests inject recorded-fixture
 * replay. No adapter imports `fetch` directly.
 */
import type { Result } from '../model/errors';

/** Success envelope typed for {@link AiError} (the shared `ok` defaults to GraphError). */
export function okAi<T>(value: T): Result<T, AiError> {
	return { ok: true, value };
}

/** Failure envelope typed for {@link AiError}. */
export function errAi(error: AiError): Result<never, AiError> {
	return { ok: false, error };
}

/** One request through the injected transport. */
export interface AiTransportRequest {
	url: string;
	method: string;
	headers?: Record<string, string>;
	body?: string;
}

/** One transport response: HTTP status plus the already-parsed JSON body. */
export interface AiTransportResponse {
	status: number;
	json: unknown;
}

/** Transport contract pinned for every adapter: never `fetch`. */
export type AiTransport = (req: AiTransportRequest) => Promise<AiTransportResponse>;

/** Typed AI failure carried inside the `Result` envelope (never thrown). */
export type AiError =
	| { kind: 'unavailable'; reason: string }
	| { kind: 'transport'; message: string }
	| { kind: 'http'; status: number; message: string }
	| { kind: 'malformed'; message: string }
	| { kind: 'timeout'; timeoutMs: number };

/** Capability probe result: per-route availability plus a typed reason when down. */
export interface AiCapabilities {
	embed: boolean;
	chat: boolean;
	decide: boolean;
	models: string[];
	latencyMs?: number;
	/** Present when a route is unavailable; carries no headers or key material. */
	reason?: string;
}

/** Normalized chat answer at the adapter boundary (wire shapes differ per family). */
export interface ChatResult {
	text: string;
	model: string;
	promptTokens?: number;
	completionTokens?: number;
}

/** One tribunal chat request: a single prompt string (delimiting is the caller's job). */
export interface TribunalChatRequest {
	prompt: string;
}

/** One System-1 question (Jev-compatible): a type plus optional instructions. */
export interface System1Question {
	type: string;
	instructions?: string;
}

/** One System-1 decision request; `decide` returns null-value on abstention. */
export interface System1Request {
	state: string;
	questions: Readonly<Record<string, System1Question>>;
}

/** A typed System-1 decision (opaque answers map; the System-1 adapter owns its shape). */
export interface System1Decision {
	answers: Readonly<Record<string, unknown>>;
	status?: string;
}

/**
 * The contract Phase 12 automation will consume too. `decide` on a
 * non-System-1 route family returns `ok(null)` (abstain semantics) so later
 * adapters implement the same signature without port churn.
 */
export interface AiProviderPort {
	readonly modelId: string;
	capabilities(): Promise<AiCapabilities>;
	embed(texts: readonly string[]): Promise<Result<readonly Float32Array[], AiError>>;
	chat(req: TribunalChatRequest): Promise<Result<ChatResult, AiError>>;
	decide(req: System1Request): Promise<Result<System1Decision | null, AiError>>;
}

/** Pinned per-route budget floor (ms) applied from settings at composition. */
export const MIN_TIMEOUT_MS = 3000;
/** Pinned per-route budget ceiling (ms) applied from settings at composition. */
export const MAX_TIMEOUT_MS = 60000;

/** Clamps a settings timeout into [3000, 60000]; non-finite values take the fallback. */
export function clampBudgetMs(value: number | undefined, fallback: number): number {
	if (value === undefined || !Number.isFinite(value)) return fallback;
	return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.round(value)));
}

/**
 * Logical total-budget race (`RequestUrlParam` has no timeout/abort field):
 * resolves `errAi({kind:'timeout'})` when the budget passes first and discards
 * the late answer. The timer is always cleared in `finally`.
 */
export async function raceWithTimeout<T>(
	work: Promise<T>,
	timeoutMs: number,
): Promise<Result<T, AiError>> {
	let timer: number | undefined;
	const timeout = new Promise<Result<T, AiError>>((resolve) => {
		timer = window.setTimeout(() => resolve(errAi({ kind: 'timeout', timeoutMs })), timeoutMs);
	});
	try {
		return await Promise.race([
			work.then(
				(value): Result<T, AiError> => okAi(value),
				(): Result<T, AiError> => errAi({ kind: 'transport', message: 'provider request failed' }),
			),
			timeout,
		]);
	} finally {
		if (timer !== undefined) window.clearTimeout(timer);
	}
}

/** Shared typed reason for the unconfigured route (also read by the embedding cache). */
export const DISABLED_REASON = 'provider disabled';

/** The unconfigured route: every capability false, zero transport, never throws. */
export class DisabledAiPort implements AiProviderPort {
	readonly modelId = '';

	async capabilities(): Promise<AiCapabilities> {
		return { embed: false, chat: false, decide: false, models: [], reason: DISABLED_REASON };
	}

	async embed(_texts: readonly string[]): Promise<Result<readonly Float32Array[], AiError>> {
		return errAi({ kind: 'unavailable', reason: DISABLED_REASON });
	}

	async chat(_req: TribunalChatRequest): Promise<Result<ChatResult, AiError>> {
		return errAi({ kind: 'unavailable', reason: DISABLED_REASON });
	}

	async decide(_req: System1Request): Promise<Result<System1Decision | null, AiError>> {
		return okAi(null);
	}
}
