/**
 * Analysis report assembly: the kernels' outputs become one canonical
 * plain-data report - summary, authority cut, metric records, truncation.
 */
import { round3 } from '../detection/constants';
import type { GraphView } from '../detection/graphView';
import { densityBandFor, densityOf, densityRatioOf } from '../detection/health';
import { compareCodeUnits } from '../detection/id';
import { computeMetrics, type AnalysisValues } from '../detection/metrics';
import type { AnalysisReport, AnalysisSummary, AuthorityRecord, PageRankMethod } from './types';

/** Everything the report is assembled from: the graph, its partition and the rank vector. */
export interface AssembleAnalysisReportInput {
	readonly graph: GraphView;
	readonly communities: ReadonlyMap<string, number>;
	/** Rank vector over the graph's sorted notes (PageRank or degree centrality). */
	readonly rank: Float64Array;
	readonly authorities: readonly AuthorityRecord[];
	readonly method: PageRankMethod;
	readonly now: number;
}

/** Score-descending, path-ascending authority order - the cut is never re-sorted elsewhere. */
function rankAuthorities(authorities: readonly AuthorityRecord[]): AuthorityRecord[] {
	return [...authorities].sort(
		(a, b) => b.score - a.score || compareCodeUnits(a.path, b.path),
	);
}

/**
 * Assembles the canonical report: rounds every score at the record boundary,
 * sorts the authority cut, fills the summary (the density band from the exact
 * ratio, never the rounded one) and extends the metric records with the rank.
 */
export function assembleAnalysisReport(input: AssembleAnalysisReportInput): AnalysisReport {
	const { graph, communities, rank, method, now } = input;
	const notes = graph.sortedNotes.length;
	const logicalEdges = graph.logicalEdgeCount;
	const analysisValues = new Map<string, AnalysisValues>();
	for (const [position, path] of graph.sortedNotes.entries()) {
		const value = rank[position];
		if (value !== undefined) analysisValues.set(path, { pageRank: round3(value) });
	}
	const authorities = rankAuthorities(input.authorities);
	const summary: AnalysisSummary = {
		notes,
		edges: logicalEdges,
		density: densityOf(notes, logicalEdges),
		densityBand: densityBandFor(densityRatioOf(notes, logicalEdges)).id,
		authorityCount: authorities.length,
		pageRankMethod: method,
		generatedAt: now,
	};
	return {
		summary,
		authorities,
		metrics: computeMetrics(graph, communities, analysisValues),
		truncated: false,
	};
}
