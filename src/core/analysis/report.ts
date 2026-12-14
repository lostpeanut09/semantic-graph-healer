/**
 * Analysis report assembly: the kernels' outputs become one canonical
 * plain-data report - summary, authority cut, metric records, truncation.
 */
import type { GraphView } from '../detection/graphView';
import type { AnalysisReport, AuthorityRecord, PageRankMethod } from './types';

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

/** RED stub: an empty report that ignores the graph and the rank vector. */
export function assembleAnalysisReport(input: AssembleAnalysisReportInput): AnalysisReport {
	return {
		summary: {
			notes: 0,
			edges: 0,
			density: 0,
			densityBand: '',
			authorityCount: 0,
			pageRankMethod: input.method,
			generatedAt: input.now,
		},
		authorities: [],
		metrics: [],
		truncated: false,
	};
}
