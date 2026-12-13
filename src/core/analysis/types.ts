/**
 * The analysis-level contracts every kernel shares: the option shapes the
 * worker parses, the authority record the report transports, and the method
 * tag that says how a rank vector was produced.
 *
 * This module imports nothing - it is the leaf of the analysis dependency
 * graph, so kernels and the report can both depend on it without a cycle.
 */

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
