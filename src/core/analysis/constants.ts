/**
 * Every tunable number the analysis kernels read, grouped per kernel and
 * injected through function arguments - no algorithm module imports a number
 * directly (the same rule the detection core follows).
 */

/** Every tunable number the analysis kernels read; injected, never imported as a literal. */
export interface AnalysisConstants {
	readonly pageRank: {
		/** Damping factor of the power iteration (networkx default). */
		readonly damping: number;
		/** Convergence threshold on the L1 delta, compared against `n * tolerance`. */
		readonly tolerance: number;
		/** Hard stop for the power iteration, so a hostile graph cannot spin forever. */
		readonly maxIterations: number;
		/** Share of notes kept as authorities: `max(1, ceil(share * n))`. */
		readonly authorityShare: number;
		/** Density ratio above which the degree fallback replaces the power iteration. */
		readonly densityFallback: number;
	};
	/** Seed for every deterministic sampler (betweenness/closeness pivots). */
	readonly pivotSeed: number;
	/** Decimals kept when a score crosses a record boundary. */
	readonly roundTo: number;
}

/** The shipped defaults: PageRank semantics from networkx plus the project's own guards. */
export const DEFAULT_ANALYSIS_CONSTANTS: AnalysisConstants = Object.freeze({
	pageRank: Object.freeze({
		damping: 0.85,
		tolerance: 1e-6,
		maxIterations: 100,
		authorityShare: 0.05,
		densityFallback: 0.1,
	}),
	pivotSeed: 0x5eed,
	roundTo: 3,
});
