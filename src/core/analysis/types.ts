/**
 * The analysis-level contracts every kernel shares: the option shapes the
 * worker parses, the authority record the report transports, and the method
 * tag that says how a rank vector was produced.
 *
 * It has no runtime dependency beyond the constants module and borrows only
 * types from the detection contract, so kernels and the report can both
 * depend on it without a cycle.
 */
import type { TopologicalMetricRecord } from '../detection/types';
import { DEFAULT_ANALYSIS_CONSTANTS, type AnalysisConstants } from './constants';

/** How a centrality vector was produced: exact power iteration or the degree fallback. */
export type PageRankMethod = 'power-iteration' | 'degree-fallback';

/** One authority note: its path, its rounded score, and its 1-based position. */
export interface AuthorityRecord {
	readonly path: string;
	readonly score: number;
	readonly rank: number;
}

/** Tunable analysis behavior; every field optional because callers pass only what they override. */
export interface AnalysisOptions {
	readonly pageRankDamping?: number;
	readonly pageRankMaxIterations?: number;
	/** Clock stamp carried into the report; resolved to the current time when omitted. */
	readonly now?: number;
}

/** The clamped option values the kernels actually read - no caller value is trusted raw. */
export interface ResolvedAnalysisOptions {
	readonly pageRankDamping: number;
	readonly pageRankMaxIterations: number;
	readonly now: number;
}

/** One analysis pass rolled up: counters, density band and how the rank vector was produced. */
export interface AnalysisSummary {
	readonly notes: number;
	readonly edges: number;
	readonly density: number;
	readonly densityBand: string;
	readonly authorityCount: number;
	readonly pageRankMethod: PageRankMethod;
	readonly generatedAt: number;
}

/**
 * One whole analysis pass as plain data: the summary, the authority cut, the
 * per-note metric records and whether any list was truncated.
 *
 * Later plans extend this with their own lists (centrality, clustering,
 * co-citation, similarities, predictions, MOC suggestions); nothing is
 * declared before a plan can produce it.
 */
export interface AnalysisReport {
	readonly summary: AnalysisSummary;
	readonly authorities: readonly AuthorityRecord[];
	readonly metrics: readonly TopologicalMetricRecord[];
	readonly truncated: boolean;
}

/** RED stub: returns the raw caller values, trusting the payload. */
export function resolveAnalysisOptions(
	options: AnalysisOptions | undefined,
	constants: AnalysisConstants = DEFAULT_ANALYSIS_CONSTANTS,
): ResolvedAnalysisOptions {
	return {
		pageRankDamping: options?.pageRankDamping ?? constants.pageRank.damping,
		pageRankMaxIterations: options?.pageRankMaxIterations ?? constants.pageRank.maxIterations,
		now: options?.now ?? Date.now(),
	};
}
