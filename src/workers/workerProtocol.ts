/**
 * The `{id, kind, payload}` protocol between the host and the analysis worker.
 * The host validates both directions with zod/mini before sending or consuming
 * them; the worker trusts what it receives because the host is its only sender,
 * and the worker bundle never imports zod (A4).
 */
import * as z from 'zod/mini';
import type { BetweennessMethod } from '../core/analysis/betweenness';
import type { AnalysisOptions, AnalysisReport } from '../core/analysis/types';
import type { DetectionOptions, DetectionReport } from '../core/detection/types';
import { err, ok, type GraphError, type Result } from '../model/errors';
import type { NoteFacts } from '../model/noteFacts';
import { typedEdgeSchema } from '../model/schemas';
import type { GraphDelta, GraphStats } from '../ports/graphEngine';

/** Protocol version shared by the host and the analysis worker; bump on any message-shape change. */
export const WORKER_PROTOCOL_VERSION = 3;

/** One note's full edge contribution; the path is the note being (re)indexed. */
export const noteDeltaSchema = z.object({ path: z.string(), edges: z.array(typedEdgeSchema) });

/** A batch of index changes: notes to (re)index and notes to drop. */
export const graphDeltaSchema = z.object({
	upserts: z.array(noteDeltaSchema),
	deletes: z.array(z.string()),
});

/** The counters the worker reports back; mirrors the GraphStats port type. */
export const graphStatsSchema = z.strictObject({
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
	headings: z.array(z.string()),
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

/** Every AnalysisOptions field, each optional; mirrors the analysis contract. */
export const analysisOptionsSchema = z.object({
	pageRankDamping: z.optional(z.number()),
	pageRankMaxIterations: z.optional(z.number()),
	now: z.optional(z.number()),
});

/** One finding as data: stable id, kind, confidence, affected notes, explanation, repair. */
const findingSchema = z.strictObject({
	id: z.string(),
	kind: z.string(),
	confidence: z.number(),
	notes: z.array(z.string()),
	explanation: z.string(),
	suggestion: z.strictObject({ kind: z.string(), payload: z.unknown() }),
});

/** One topological metric record; the two Phase 6 fields stay optional. */
const metricRecordSchema = z.strictObject({
	path: z.string(),
	inDegree: z.number(),
	outDegree: z.number(),
	degree: z.number(),
	community: z.nullable(z.number()),
	pageRank: z.optional(z.number()),
	betweenness: z.optional(z.number()),
});

/** How centrality was produced; mirrors BetweennessMethod (exact, sampled(k), skipped). */
const betweennessMethodSchema = z.custom<BetweennessMethod>(
	(value) => typeof value === 'string' && /^(exact|skipped-dense|sampled\(\d+\))$/.test(value),
	'betweennessMethod must be exact, skipped-dense or sampled(k)',
);

/** One note's centrality at the boundary: a path and two finite rounded scores. */
const centralityRecordSchema = z.strictObject({
	path: z.string(),
	betweenness: z.number().check(z.refine(Number.isFinite, { message: 'betweenness must be finite' })),
	closenessHarmonic: z
		.number()
		.check(z.refine(Number.isFinite, { message: 'closenessHarmonic must be finite' })),
});

/**
 * A complete detection report crossing back to the host: the shape
 * `runDetection` produces, field for field (T-05-12: a spoofed or half-formed
 * report must never resolve a caller). Strict objects, like the analysis
 * report: a field the schema does not know is an error, never a silent strip.
 */
export const detectionReportSchema = z.strictObject({
	findings: z.array(findingSchema),
	health: z.strictObject({
		connectivity: z.number(),
		linkIntegrity: z.number(),
		structure: z.number(),
		freshness: z.number(),
		densityBand: z.string(),
	}),
	metrics: z.array(metricRecordSchema),
	summary: z.strictObject({
		notes: z.number(),
		edges: z.number(),
		unresolved: z.number(),
		maxInDegree: z.number(),
		maxOutDegree: z.number(),
		communityCount: z.number(),
		density: z.number(),
		densityBand: z.string(),
	}),
	canvas: z.strictObject({
		canvases: z.number(),
		parsed: z.number(),
		skipped: z.array(z.strictObject({ path: z.string(), reason: z.string() })),
		danglingEdges: z.number(),
		findings: z.array(findingSchema),
	}),
	generatedAt: z.number(),
	graph: graphStatsSchema,
	factCoverage: z.strictObject({ notesWithFacts: z.number(), totalNotes: z.number() }),
	detectorErrors: z.array(z.strictObject({ detector: z.string(), message: z.string() })),
});

/** One note's clustering at the boundary: a path, a finite local coefficient and its triangle count. */
const clusteringRecordSchema = z.strictObject({
	path: z.string(),
	local: z.number().check(z.refine(Number.isFinite, { message: 'local must be finite' })),
	triangles: z.number(),
});

/** One note's co-citation row at the boundary: ranked partners with numeric scores and the kept maximum. */
const cocitationRecordSchema = z.strictObject({
	path: z.string(),
	partners: z.array(z.strictObject({ path: z.string(), score: z.number() })),
	maxScore: z.number(),
});

/** One note's similarity row at the boundary: a path and its numeric Jaccard partners. */
const similarityRecordSchema = z.strictObject({
	path: z.string(),
	partners: z.array(z.strictObject({ path: z.string(), score: z.number() })),
});

/** One predicted link at the boundary: the path, all three component scores and the blend. */
const predictionCandidateSchema = z.strictObject({
	path: z.string(),
	jaccard: z.number(),
	adamicAdar: z.number(),
	resourceAllocation: z.number(),
	blended: z.number(),
});

/** One note's prediction row at the boundary: a path and its capped, explained candidates. */
const predictionRecordSchema = z.strictObject({
	path: z.string(),
	candidates: z.array(predictionCandidateSchema),
});

/**
 * One MOC suggestion at the boundary: the ranked, capped members, the full
 * community size, the title and score, and the typed create-moc payload Phase
 * 08 executes. Mirrors MocSuggestion field for field.
 */
const mocSuggestionSchema = z.strictObject({
	community: z.number(),
	members: z.array(z.string()),
	totalMembers: z.number(),
	suggestedTitle: z.string(),
	score: z.number(),
	suggestion: z.strictObject({
		kind: z.literal('create-moc'),
		payload: z.strictObject({
			community: z.number(),
			title: z.string(),
			members: z.array(z.string()),
		}),
	}),
});

/**
 * A complete analysis report crossing back to the host: the summary, the
 * authority cut, the metric records and the truncation flag, field for field
 * (T-06-28: a spoofed or half-formed report must never resolve a caller).
 * Strict objects: a field the schema does not know is a parse error, never a
 * silent strip (the one exception is the `truncated` flag map, whose keys are
 * the per-list flags themselves).
 */
export const analysisReportSchema = z.strictObject({
	summary: z.strictObject({
		notes: z.number(),
		edges: z.number(),
		density: z.number(),
		densityBand: z.string(),
		authorityCount: z.number(),
		pageRankMethod: z.enum(['power-iteration', 'degree-fallback']),
		betweennessMethod: betweennessMethodSchema,
		clusteringGlobal: z.number(),
		generatedAt: z.number(),
	}),
	authorities: z.array(z.strictObject({ path: z.string(), score: z.number(), rank: z.number() })),
	metrics: z.array(metricRecordSchema),
	centrality: z.array(centralityRecordSchema),
	clustering: z.array(clusteringRecordSchema),
	cocitation: z.array(cocitationRecordSchema),
	similarities: z.array(similarityRecordSchema),
	predictions: z.array(predictionRecordSchema),
	mocSuggestions: z.array(mocSuggestionSchema),
	// One flag per transport list; a partial record is valid (only the lists that
	// were actually bounded need a flag), but every value must be a boolean.
	truncated: z.record(z.string(), z.boolean()),
});

/** The request envelope; `payload` is validated per kind below. */
export const workerRequestSchema = z.object({
	id: z.number(),
	kind: z.enum(['ping', 'apply', 'stats', 'facts', 'detect', 'analyze']),
	payload: z.optional(z.unknown()),
});

/** The response envelope; `stats`/`report`/`error` are validated per kind below. */
export const workerResponseSchema = z.object({
	id: z.number(),
	kind: z.enum(['ok', 'detected', 'analyzed', 'error']),
	stats: z.optional(graphStatsSchema),
	report: z.optional(z.unknown()),
	error: z.optional(z.object({ kind: z.literal('vault'), message: z.string() })),
});

/** A host-to-worker request after boundary validation: index, stats, facts, detect or analyze. */
export type ParsedRequest =
	| { id: number; kind: 'ping'; payload: null }
	| { id: number; kind: 'apply'; payload: GraphDelta }
	| { id: number; kind: 'stats'; payload: null }
	| { id: number; kind: 'facts'; payload: { notes: NoteFacts[] } }
	| { id: number; kind: 'detect'; payload: { options: DetectionOptions } }
	| { id: number; kind: 'analyze'; payload: { options: AnalysisOptions } };

/** A worker-to-host response after boundary validation: stats, a report, or a typed error. */
export type ParsedResponse =
	| { id: number; kind: 'ok'; stats: GraphStats }
	| { id: number; kind: 'detected'; report: DetectionReport }
	| { id: number; kind: 'analyzed'; report: AnalysisReport }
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
 * facts, `detect` an options object, and `analyze` an analysis options object
 * (a bare options object is wrapped for both).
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
		case 'analyze': {
			// Same shape as detect: the canonical payload is { options }, a bare
			// options object is accepted, and an explicit null still fails (IN-05).
			const options =
				typeof payload === 'object' && payload !== null && !Array.isArray(payload)
					? (payload as { options?: unknown }).options
					: undefined;
			const candidate = options === undefined ? payload : options;
			const parsed = analysisOptionsSchema.safeParse(candidate === undefined ? {} : candidate);
			if (!parsed.success) {
				return err({ kind: 'parse', path: 'worker:request', issues: issuesOf(parsed.error) });
			}
			return ok({ id, kind: 'analyze', payload: { options: parsed.data } });
		}
	}
}

/**
 * Validates a raw worker response. An `ok` response must carry stats, a
 * `detected` or `analyzed` response its kind's report and an `error` response a
 * message, so the host never reads a half-formed envelope (05-RESEARCH Pitfall
 * 16, T-06-28).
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
		const parsed = detectionReportSchema.safeParse(report);
		if (!parsed.success) {
			return err({ kind: 'parse', path: 'worker:response', issues: issuesOf(parsed.error) });
		}
		// The schema validates the full structure; the cast only narrows its
		// string fields to the DetectorId/SuggestionKind unions the model declares.
		return ok({ id, kind: 'detected', report: parsed.data as DetectionReport });
	}
	if (kind === 'analyzed') {
		if (!report) return parseFailure('worker:response', 'analyzed response requires report');
		const parsed = analysisReportSchema.safeParse(report);
		if (!parsed.success) {
			return err({ kind: 'parse', path: 'worker:response', issues: issuesOf(parsed.error) });
		}
		return ok({ id, kind: 'analyzed', report: parsed.data });
	}
	if (!error) return parseFailure('worker:response', 'error response requires an error message');
	return ok({ id, kind: 'error', error: { kind: 'vault', message: error.message } });
}
