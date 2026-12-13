/**
 * The `{id, kind, payload}` protocol between the host and the analysis worker.
 * The host validates both directions with zod/mini before sending or consuming
 * them; the worker trusts what it receives because the host is its only sender,
 * and the worker bundle never imports zod (A4).
 */
import * as z from 'zod/mini';
import { err, ok, type GraphError, type Result } from '../model/errors';
import { typedEdgeSchema } from '../model/schemas';
import type { GraphDelta, GraphStats } from '../ports/graphEngine';

/** Protocol version shared by the host and the analysis worker; bump on any message-shape change. */
export const WORKER_PROTOCOL_VERSION = 1;

/** One note's full edge contribution; the path is the note being (re)indexed. */
export const noteDeltaSchema = z.object({ path: z.string(), edges: z.array(typedEdgeSchema) });

/** A batch of index changes: notes to (re)index and notes to drop. */
export const graphDeltaSchema = z.object({
	upserts: z.array(noteDeltaSchema),
	deletes: z.array(z.string()),
});

/** The counters the worker reports back; mirrors the GraphStats port type. */
export const graphStatsSchema = z.object({
	nodes: z.number(),
	edges: z.number(),
	unresolved: z.number(),
});

// RED stubs (05-08 Task 1): deliberately wrong-value schemas so the new tests
// import and fail on their planned assertions instead of a module load error.
// The GREEN commit replaces every one of them with the real v2 schema.
/** RED stub: the real note-facts schema is written in GREEN. */
export const noteFactsSchema = z.object({ path: z.string() });

/** RED stub: accepts anything until GREEN narrows it to the option fields. */
export const detectionOptionsSchema = z.unknown();

/** RED stub: accepts anything until GREEN validates the report shape. */
export const detectionReportSchema = z.unknown();

/** The request envelope; `payload` is validated per kind below. */
export const workerRequestSchema = z.object({
	id: z.number(),
	kind: z.enum(['ping', 'apply', 'stats']),
	payload: z.optional(z.unknown()),
});

/** The response envelope; `stats`/`error` are required per kind below. */
export const workerResponseSchema = z.object({
	id: z.number(),
	kind: z.enum(['ok', 'error']),
	stats: z.optional(graphStatsSchema),
	error: z.optional(z.object({ kind: z.literal('vault'), message: z.string() })),
});

/** A host-to-worker request after boundary validation: ping, apply a graph delta, or read stats. */
export type ParsedRequest =
	| { id: number; kind: 'ping'; payload: null }
	| { id: number; kind: 'apply'; payload: GraphDelta }
	| { id: number; kind: 'stats'; payload: null };

/** A worker-to-host response after boundary validation: success with stats, or a typed error. */
export type ParsedResponse =
	| { id: number; kind: 'ok'; stats: GraphStats }
	| { id: number; kind: 'error'; error: GraphError };

function issuesOf(error: {
	issues: ReadonlyArray<{ readonly path: ReadonlyArray<PropertyKey>; readonly message: string }>;
}): string[] {
	return error.issues.map((issue) => `${issue.path.join('.') || 'root'}: ${issue.message}`);
}

function parseFailure(path: string, message: string): Result<never, GraphError> {
	return err({ kind: 'parse', path, issues: [message] });
}

/**
 * Validates a raw worker request. The envelope is checked first, then the kind's
 * payload: `ping`/`stats` carry nothing, `apply` must be a well-formed delta
 * (which bounds every edge through typedEdgeSchema).
 */
export function parseWorkerRequest(raw: unknown): Result<ParsedRequest, GraphError> {
	const envelope = workerRequestSchema.safeParse(raw);
	if (!envelope.success) {
		return err({ kind: 'parse', path: 'worker:request', issues: issuesOf(envelope.error) });
	}
	const { id, kind, payload } = envelope.data;
	switch (kind) {
		case 'ping':
		case 'stats': {
			if (payload !== null && payload !== undefined) {
				return parseFailure('worker:request', `${kind} payload must be null`);
			}
			if (kind === 'ping') return ok({ id, kind: 'ping', payload: null });
			return ok({ id, kind: 'stats', payload: null });
		}
		case 'apply': {
			const parsed = graphDeltaSchema.safeParse(payload);
			if (!parsed.success) {
				return err({ kind: 'parse', path: 'worker:request', issues: issuesOf(parsed.error) });
			}
			return ok({ id, kind: 'apply', payload: parsed.data });
		}
	}
}

/**
 * Validates a raw worker response. An `ok` response must carry stats and an
 * `error` response must carry a message, so the host never reads a half-formed
 * envelope.
 */
export function parseWorkerResponse(raw: unknown): Result<ParsedResponse, GraphError> {
	const envelope = workerResponseSchema.safeParse(raw);
	if (!envelope.success) {
		return err({ kind: 'parse', path: 'worker:response', issues: issuesOf(envelope.error) });
	}
	const { id, kind, stats, error } = envelope.data;
	if (kind === 'ok') {
		if (!stats) return parseFailure('worker:response', 'ok response requires stats');
		return ok({ id, kind: 'ok', stats });
	}
	if (!error) return parseFailure('worker:response', 'error response requires an error message');
	return ok({ id, kind: 'error', error: { kind: 'vault', message: error.message } });
}
