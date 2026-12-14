/**
 * The `{id, kind, payload}` protocol between the host and the analysis worker.
 * The host validates both directions with zod/mini before sending or consuming
 * them; the worker trusts what it receives because the host is its only sender,
 * and the worker bundle never imports zod (A4).
 */
import * as z from 'zod/mini';
import type { AnalysisOptions, AnalysisReport } from '../core/analysis/types';
import type { DetectionOptions, DetectionReport } from '../core/detection/types';
import { err, ok, type GraphError, type Result } from '../model/errors';
import type { NoteFacts } from '../model/noteFacts';
import { typedEdgeSchema } from '../model/schemas';
import type { GraphDelta, GraphStats } from '../ports/graphEngine';

/** Protocol version shared by the host and the analysis worker; bump on any message-shape change. */
export const WORKER_PROTOCOL_VERSION = 2;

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

/** The allow-listed frontmatter summary as it crosses the worker boundary. */
export const frontmatterFactsSchema = z.object({
	multiValueKeys: z.array(z.object({ key: z.string(), values: z.array(z.string()) })),
	scalars: z.record(z.string(), z.string()),
});

/** One note's sanitized metadata; mirrors the NoteFacts model type. */
export const noteFactsSchema = z.object({
	path: z.string(),
	name: z.string(),
	folder: z.string(),
	tags: z.array(z.string()),
	frontmatter: frontmatterFactsSchema,
	mtime: z.number(),
});

/** A facts batch request payload: last write wins per path in the core. */
const factsPayloadSchema = z.object({ notes: z.array(noteFactsSchema) });

/** Every DetectionOptions field, each optional; mirrors the detection contract. */
export const detectionOptionsSchema = z.object({
	orphanEdgeFilter: z.optional(z.enum(['all', 'hierarchy'])),
	cycleScope: z.optional(z.enum(['vault', 'folder'])),
	allowNextBranching: z.optional(z.boolean()),
	allowPrevBranching: z.optional(z.boolean()),
	blackHoleMinInDegree: z.optional(z.number()),
	mocSaturationMaxChildren: z.optional(z.number()),
	now: z.optional(z.number()),
	analyzedAt: z.optional(z.nullable(z.number())),
	lastMetadataEventAt: z.optional(z.nullable(z.number())),
});

/** RED stub: accepts anything; the real option fields land with the analyze kind. */
export const analysisOptionsSchema = z.object({});

/** RED stub: accepts anything; the real report mirror lands with the analyzed kind. */
export const analysisReportSchema = z.object({});

/** One finding as data: stable id, kind, confidence, affected notes, explanation, repair. */
const findingSchema = z.object({
	id: z.string(),
	kind: z.string(),
	confidence: z.number(),
	notes: z.array(z.string()),
	explanation: z.string(),
	suggestion: z.object({ kind: z.string(), payload: z.unknown() }),
});

/** One topological metric record; the two Phase 6 fields stay optional. */
const metricRecordSchema = z.object({
	path: z.string(),
	inDegree: z.number(),
	outDegree: z.number(),
	degree: z.number(),
	community: z.nullable(z.number()),
	pageRank: z.optional(z.number()),
	betweenness: z.optional(z.number()),
});

/**
 * A complete detection report crossing back to the host: the shape
 * `runDetection` produces, field for field (T-05-12: a spoofed or half-formed
 * report must never resolve a caller).
 */
export const detectionReportSchema = z.object({
	findings: z.array(findingSchema),
	health: z.object({
		connectivity: z.number(),
		linkIntegrity: z.number(),
		structure: z.number(),
		freshness: z.number(),
		densityBand: z.string(),
	}),
	metrics: z.array(metricRecordSchema),
	summary: z.object({
		notes: z.number(),
		edges: z.number(),
		unresolved: z.number(),
		maxInDegree: z.number(),
		maxOutDegree: z.number(),
		communityCount: z.number(),
		density: z.number(),
		densityBand: z.string(),
	}),
	canvas: z.object({
		canvases: z.number(),
		parsed: z.number(),
		skipped: z.array(z.object({ path: z.string(), reason: z.string() })),
		danglingEdges: z.number(),
		findings: z.array(findingSchema),
	}),
	generatedAt: z.number(),
	graph: graphStatsSchema,
	factCoverage: z.object({ notesWithFacts: z.number(), totalNotes: z.number() }),
	detectorErrors: z.array(z.object({ detector: z.string(), message: z.string() })),
});

/** The request envelope; `payload` is validated per kind below. */
export const workerRequestSchema = z.object({
	id: z.number(),
	kind: z.enum(['ping', 'apply', 'stats', 'facts', 'detect']),
	payload: z.optional(z.unknown()),
});

/** The response envelope; `stats`/`report`/`error` are required per kind below. */
export const workerResponseSchema = z.object({
	id: z.number(),
	kind: z.enum(['ok', 'detected', 'error']),
	stats: z.optional(graphStatsSchema),
	report: z.optional(detectionReportSchema),
	error: z.optional(z.object({ kind: z.literal('vault'), message: z.string() })),
});

/** A host-to-worker request after boundary validation: index, stats, facts, or detect. */
export type ParsedRequest =
	| { id: number; kind: 'ping'; payload: null }
	| { id: number; kind: 'apply'; payload: GraphDelta }
	| { id: number; kind: 'stats'; payload: null }
	| { id: number; kind: 'facts'; payload: { notes: NoteFacts[] } }
	| { id: number; kind: 'detect'; payload: { options: DetectionOptions } };

/** A worker-to-host response after boundary validation: stats, a report, or a typed error. */
export type ParsedResponse =
	| { id: number; kind: 'ok'; stats: GraphStats }
	| { id: number; kind: 'detected'; report: DetectionReport }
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
 * (which bounds every edge through typedEdgeSchema), `facts` a batch of note
 * facts, and `detect` an options object (a bare options object is wrapped).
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
		case 'facts': {
			const parsed = factsPayloadSchema.safeParse(payload);
			if (!parsed.success) {
				return err({ kind: 'parse', path: 'worker:request', issues: issuesOf(parsed.error) });
			}
			return ok({ id, kind: 'facts', payload: parsed.data });
		}
		case 'detect': {
			// The canonical payload is { options }, but a bare options object is accepted too.
			// An explicit null is NOT "no options": it must fail validation, not fall back
			// to the envelope (IN-05).
			const options =
				typeof payload === 'object' && payload !== null && !Array.isArray(payload)
					? (payload as { options?: unknown }).options
					: undefined;
			const candidate = options === undefined ? payload : options;
			const parsed = detectionOptionsSchema.safeParse(candidate === undefined ? {} : candidate);
			if (!parsed.success) {
				return err({ kind: 'parse', path: 'worker:request', issues: issuesOf(parsed.error) });
			}
			return ok({ id, kind: 'detect', payload: { options: parsed.data } });
		}
	}
}

/**
 * Validates a raw worker response. An `ok` response must carry stats, a
 * `detected` response its report and an `error` response a message, so the host
 * never reads a half-formed envelope (05-RESEARCH Pitfall 16).
 */
export function parseWorkerResponse(raw: unknown): Result<ParsedResponse, GraphError> {
	const envelope = workerResponseSchema.safeParse(raw);
	if (!envelope.success) {
		return err({ kind: 'parse', path: 'worker:response', issues: issuesOf(envelope.error) });
	}
	const { id, kind, stats, report, error } = envelope.data;
	if (kind === 'ok') {
		if (!stats) return parseFailure('worker:response', 'ok response requires stats');
		return ok({ id, kind: 'ok', stats });
	}
	if (kind === 'detected') {
		if (!report) return parseFailure('worker:response', 'detected response requires report');
		// The schema validates the full structure; the cast only narrows its
		// string fields to the DetectorId/SuggestionKind unions the model declares.
		return ok({ id, kind: 'detected', report: report as DetectionReport });
	}
	if (!error) return parseFailure('worker:response', 'error response requires an error message');
	return ok({ id, kind: 'error', error: { kind: 'vault', message: error.message } });
}
