/**
 * Topological metric records and the report-level summary derived from them.
 *
 * The record functions (computeMetrics, summarizeMetrics) land with the health
 * axes; the summary type lives here because DetectionReport embeds it.
 */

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
