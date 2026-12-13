/**
 * Topological metric records and the report-level summary derived from them.
 *
 * RED stub: the record functions return placeholders; the real derivations
 * land in the GREEN step.
 */
import type { GraphStats } from '../../ports/graphEngine';
import type { GraphView } from './graphView';
import type { TopologicalMetricRecord } from './types';

/** Report-level rollup of the metric records plus graph counters. */
export interface MetricsSummary {
	readonly notes: number;
	readonly edges: number;
	readonly unresolved: number;
	readonly maxInDegree: number;
	readonly maxOutDegree: number;
	readonly communityCount: number;
	readonly density: number;
	readonly densityBand: string;
}

/** One record per note, sorted by path; the Phase 6 fields stay absent. */
export function computeMetrics(
	graph: GraphView,
	communities: ReadonlyMap<string, number>,
): TopologicalMetricRecord[] {
	void graph;
	void communities;
	return [];
}

/** Report-level rollup of the records plus graph counters. */
export function summarizeMetrics(
	graph: GraphView,
	stats: GraphStats,
	records: readonly TopologicalMetricRecord[],
): MetricsSummary {
	void graph;
	void stats;
	void records;
	return {
		notes: -1,
		edges: -1,
		unresolved: -1,
		maxInDegree: -1,
		maxOutDegree: -1,
		communityCount: -1,
		density: -1,
		densityBand: 'stub',
	};
}
