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

export const ok = <T>(value: T): Result<T> => ({ ok: true, value });

export const err = <E>(error: E): Result<never, E> => ({ ok: false, error });
