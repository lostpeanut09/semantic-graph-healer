/**
 * Topological metric records (ANL-10) and the report-level summary derived
 * from them. The pageRank/betweenness fields are analysis-owned: the analysis
 * pass fills them and surfaces them through AnalysisReport. This module only
 * copies values a kernel supplied - it never computes them.
 */
import type { GraphStats } from '../../ports/graphEngine';
import type { GraphView } from './graphView';
import { densityBandFor, densityOf, densityRatioOf } from './health';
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

/** Analysis values one note's record may carry; a kernel fills only what it computed. */
export interface AnalysisValues {
	readonly pageRank?: number;
	readonly betweenness?: number;
}

/**
 * One record per note in code-unit path order: degree from the view's cached
 * adjacency, the community from the injected partition (null when absent) and
 * the analysis values when a kernel supplied them.
 */
export function computeMetrics(
	graph: GraphView,
	communities: ReadonlyMap<string, number>,
	analysisValues?: ReadonlyMap<string, AnalysisValues>,
): TopologicalMetricRecord[] {
	return graph.sortedNotes.map((path) => {
		const inDegree = graph.inDegree(path);
		const outDegree = graph.outDegree(path);
		const values = analysisValues?.get(path);
		return {
			path,
			inDegree,
			outDegree,
			degree: inDegree + outDegree,
			community: communities.get(path) ?? null,
			// A kernel fills only what it computed: absent values leave the record at
			// exactly the five required keys instead of adding undefined fields.
			...(values?.pageRank !== undefined ? { pageRank: values.pageRank } : {}),
			...(values?.betweenness !== undefined ? { betweenness: values.betweenness } : {}),
		};
	});
}

/** Rolls the records up: counters, peak degrees, distinct communities, density and band. */
export function summarizeMetrics(
	graph: GraphView,
	stats: GraphStats,
	records: readonly TopologicalMetricRecord[],
): MetricsSummary {
	let maxInDegree = 0;
	let maxOutDegree = 0;
	const communities = new Set<number>();
	for (const record of records) {
		if (record.inDegree > maxInDegree) maxInDegree = record.inDegree;
		if (record.outDegree > maxOutDegree) maxOutDegree = record.outDegree;
		if (record.community !== null) communities.add(record.community);
	}
	const density = densityOf(stats.nodes, graph.logicalEdgeCount);
	return {
		notes: stats.nodes,
		edges: stats.edges,
		unresolved: stats.unresolved,
		maxInDegree,
		maxOutDegree,
		communityCount: communities.size,
		density,
		// Exact ratio for the band; the rounded one above is only for display (IN-04).
		densityBand: densityBandFor(densityRatioOf(stats.nodes, graph.logicalEdgeCount)).id,
	};
}
