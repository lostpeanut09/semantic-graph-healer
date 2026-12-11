/**
 * Serializable Result envelope and graph error union.
 *
 * D-03: plain tagged objects only. Phase 4 serializes this shape across the worker boundary,
 * and `structuredClone` preserves plain objects but drops `Error` prototypes — an `Error`
 * subclass would lose its discriminator while keeping its message: the worst of both worlds.
 */

export type GraphError =
	| { kind: 'not_found'; path: string }
	| { kind: 'parse'; path: string; issues: string[] }
	| { kind: 'vault'; message: string };

/** Tagged success/failure envelope; the same shape Phase 4 sends in worker messages. */
export type Result<T, E = GraphError> =
	| { ok: true; value: T }
	| { ok: false; error: E };

/** Wraps a success value in the tagged envelope; the counterpart of {@link err}. */
export const ok = <T>(value: T): Result<T> => ({ ok: true, value });

/** Wraps a failure in the tagged envelope; the counterpart of {@link ok}. */
export const err = <E>(error: E): Result<never, E> => ({ ok: false, error });

/**
 * Normalizes an unknown thrown value into the serializable {@link GraphError} union.
 *
 * `catch` binds `unknown` under `strict` (TS 4.4+): an `Error` keeps its message, a thrown
 * string becomes the message, and everything else (numbers, null, plain objects) falls back to
 * a fixed text so no raw exception shape leaks into the UI (T-02-11).
 */
export function toGraphError(cause: unknown): GraphError {
	if (cause instanceof Error) return { kind: 'vault', message: cause.message };
	if (typeof cause === 'string') return { kind: 'vault', message: cause };
	return { kind: 'vault', message: 'Unknown error' };
}

/**
 * Runs `run` and converts any throw into the tagged envelope instead of letting it escape
 * (T-02-10). The mapper receives the original thrown value untouched, so callers can widen the
 * error union; it defaults to {@link toGraphError}.
 */
export function withErrorBoundary<T, E = GraphError>(
	run: () => T,
	mapError: (cause: unknown) => E = toGraphError as (cause: unknown) => E,
): Result<T, E> {
	try {
		return { ok: true, value: run() };
	} catch (cause) {
		return { ok: false, error: mapError(cause) };
	}
}
