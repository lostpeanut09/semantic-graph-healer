/**
 * Canonical report assembly: sort findings by (kind, id), dedupe by id, derive
 * the health inputs from the canonical set, and diff reports by id.
 */
import { compareCodeUnits } from './id';
import { computeHealth } from './health';
import { computeMetrics, summarizeMetrics } from './metrics';
import type {
	CanvasReport,
	DetectionContext,
	DetectionReport,
	DetectorError,
	Finding,
} from './types';

/** A canvas report with nothing parsed: the default when no adapter ran. */
export const EMPTY_CANVAS: CanvasReport = Object.freeze({
	canvases: 0,
	parsed: 0,
	skipped: Object.freeze([]),
	danglingEdges: 0,
	findings: Object.freeze([]),
});

/**
 * Canonical order: copies, sorts by (kind, id) in code-unit order, then keeps
 * the first finding per id - so the result is both ordered and deduped.
 */
export function canonicalFindings(findings: readonly Finding[]): readonly Finding[] {
	const sorted = [...findings].sort(
		(a, b) => compareCodeUnits(a.kind, b.kind) || compareCodeUnits(a.id, b.id),
	);
	const byId = new Map<string, Finding>();
	for (const finding of sorted) {
		if (!byId.has(finding.id)) byId.set(finding.id, finding);
	}
	return [...byId.values()];
}

/** Everything a report is assembled from: detector output plus its context. */
export interface BuildReportInput {
	readonly findings: readonly Finding[];
	readonly context: DetectionContext;
	readonly detectorErrors: readonly DetectorError[];
	readonly canvas?: CanvasReport;
}

/**
 * Assembles the canonical report: deduped findings, health derived from them,
 * metric records and their summary, and the counters a consumer needs to
 * judge staleness.
 */
export function buildReport(input: BuildReportInput): DetectionReport {
	const { context } = input;
	const findings = canonicalFindings(input.findings);
	const orphans = findings.filter((finding) => finding.kind === 'orphan').length;
	const brokenLinks = findings.filter((finding) => finding.kind === 'broken-link').length;
	let taggedNotes = 0;
	for (const facts of context.notes.values()) {
		if (facts.tags.length > 0) taggedNotes += 1;
	}
	const topInDegrees = context.graph.sortedNotes
		.map((path) => context.graph.inDegree(path))
		.sort((a, b) => b - a)
		.slice(0, 3);
	const hubIncidentEdges = topInDegrees.reduce((sum, degree) => sum + degree, 0);
	const health = computeHealth(
		{
			notes: context.graph.sortedNotes.length,
			orphans,
			brokenLinks,
			logicalEdges: context.graph.logicalEdgeCount,
			taggedNotes,
			hubIncidentEdges,
			now: context.now,
			lastMetadataEventAt: context.lastMetadataEventAt,
			analyzedAt: context.analyzedAt,
		},
		context.constants,
	);
	const metrics = computeMetrics(context.graph, context.communities);
	const summary = summarizeMetrics(context.graph, context.graph.stats, metrics);
	// Counted against the indexed notes: a leftover facts entry must never make
	// coverage exceed the graph (WR-03).
	let notesWithFacts = 0;
	for (const path of context.graph.sortedNotes) {
		if (context.notes.has(path)) notesWithFacts += 1;
	}
	return {
		findings,
		health,
		metrics,
		summary,
		canvas: input.canvas ?? EMPTY_CANVAS,
		generatedAt: context.now,
		graph: context.graph.stats,
		factCoverage: {
			notesWithFacts,
			totalNotes: context.graph.sortedNotes.length,
		},
		detectorErrors: [...input.detectorErrors],
	};
}

/** What changed between two reports, by finding id. */
export interface ReportDiff {
	readonly added: readonly Finding[];
	readonly removed: readonly Finding[];
	readonly unchanged: readonly Finding[];
}

/** Diffs two reports by finding id; a null previous puts everything in added. */
export function diffReports(previous: DetectionReport | null, next: DetectionReport): ReportDiff {
	if (previous === null) {
		return { added: next.findings, removed: [], unchanged: [] };
	}
	const nextById = new Map(next.findings.map((finding) => [finding.id, finding]));
	const previousById = new Map(previous.findings.map((finding) => [finding.id, finding]));
	return {
		added: next.findings.filter((finding) => !previousById.has(finding.id)),
		removed: previous.findings.filter((finding) => !nextById.has(finding.id)),
		unchanged: next.findings.filter((finding) => previousById.has(finding.id)),
	};
}
