/**
 * Every tunable number the analysis kernels read, grouped per kernel and
 * injected through function arguments - no algorithm module imports a number
 * directly (the same rule the detection core follows).
 */
import type { TransportBudgets } from './types';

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
	/** Betweenness/closeness sampling and its guards (T-06-04). */
	readonly centrality: {
		/** At or below this note count every note is a pivot: exact Brandes. */
		readonly exactThreshold: number;
		/** Hard cap on sampled pivots above the threshold. */
		readonly pivotCap: number;
		/** Density ratio above which the centrality pass is skipped entirely. */
		readonly densityGuard: number;
		/** Cap on `pivots * (n + m)` work in the sampled pass. */
		readonly workBudget: number;
		/** Failure probability the Hoeffding union bound is stated at. */
		readonly errorDelta: number;
	};
	/** Decimals kept when a score crosses a record boundary. */
	readonly roundTo: number;
	/** Distance-2 expansion hub guard: a neighbour above this degree is not expanded (T-06-13). */
	readonly predictionHubGuard: number;
	/** Candidate cap after ordering by (common-neighbour count desc, path asc). */
	readonly predictionMaxScored: number;
	/** Jaccard partners kept per note after ordering by (score desc, path asc). */
	readonly similarityPartnerCap: number;
	/** The fixed ANL-06 blend weights applied to the normalized prediction components. */
	readonly predictionWeights: {
		readonly jaccard: number;
		readonly adamicAdar: number;
		readonly resourceAllocation: number;
	};
	/** Prediction rows kept per note after the blend and the rank ordering. */
	readonly predictionMaxCandidates: number;
	/** Co-citation source hub guard: a source with more out-links contributes no pairs (T-06-10). */
	readonly cocitationHubGuard: number;
	/** Co-citation partner cap per note: bounds the record and the accumulator. */
	readonly cocitationPairCap: number;
	/** Lowest accumulated pair score kept in a record. */
	readonly cocitationMinScore: number;
	/** Minimum community size that deserves a MOC suggestion (ANL-03). */
	readonly mocMinMembers: number;
	/** Member cap per MOC suggestion, applied after HTR ranking (T-06-21). */
	readonly mocMemberCap: number;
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
	centrality: Object.freeze({
		exactThreshold: 5000,
		pivotCap: 500,
		densityGuard: 0.1,
		workBudget: 50_000_000,
		errorDelta: 0.05,
	}),
	roundTo: 3,
	predictionHubGuard: 500,
	predictionMaxScored: 200,
	similarityPartnerCap: 20,
	predictionWeights: Object.freeze({ jaccard: 0.35, adamicAdar: 0.35, resourceAllocation: 0.3 }),
	predictionMaxCandidates: 100,
	cocitationHubGuard: 50,
	cocitationPairCap: 50,
	cocitationMinScore: 1,
	mocMinMembers: 5,
	mocMemberCap: 500,
});

/**
 * The shipped transport budgets (A8): 200k rows for every per-note record list,
 * 10k MOC suggestions (one per qualifying community) and 100k metric records
 * (one per note).
 *
 * These bound the assembled report's row count, not the memory the pass peaks
 * at: every kernel materializes its rows first - the per-note caps bound one
 * note (100 prediction candidates, 50 co-citation partners, 20 similarity
 * partners) - and truncation happens once at assembly. At the 100k-note design
 * scale each list holds at most one row per note, so no budget binds: they are
 * a guard for larger vaults, and peak memory is O(n * per-note cap). Bounding
 * the peak itself would mean applying the budgets inside the kernels (bounded
 * top-K heaps) or counting nested entries; that is a documented limitation of
 * this design, not a property of these numbers.
 */
export const DEFAULT_TRANSPORT_BUDGETS: TransportBudgets = Object.freeze({
	authorities: 200_000,
	centrality: 200_000,
	clustering: 200_000,
	cocitation: 200_000,
	mocSuggestions: 10_000,
	predictions: 200_000,
	similarities: 200_000,
	metrics: 100_000,
});
