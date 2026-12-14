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
import type { BetweennessMethod } from './betweenness';
import type { CocitationRecord } from './cocitation';
import { DEFAULT_ANALYSIS_CONSTANTS, type AnalysisConstants } from './constants';
import type { MocSuggestion } from './moc';
import type { PredictionCandidate } from './prediction';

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

/** One note's centrality as the report transports it: rounded at this boundary, never in the kernel. */
export interface CentralityRecord {
	readonly path: string;
	readonly betweenness: number;
	readonly closenessHarmonic: number;
}

/** One note's clustering evidence: the rounded local coefficient and its raw triangle count. */
export interface ClusteringRecord {
	readonly path: string;
	readonly local: number;
	readonly triangles: number;
}

/** One similar note: its path and the rounded Jaccard score against the record's note. */
export interface SimilarityPartner {
	readonly path: string;
	readonly score: number;
}

/** One note's similarity row: the capped, score-ordered Jaccard partners. */
export interface SimilarityRecord {
	readonly path: string;
	readonly partners: readonly SimilarityPartner[];
}

/** One note's prediction row: the capped candidates, each with its three components and the blend. */
export interface PredictionRecord {
	readonly path: string;
	readonly candidates: readonly PredictionCandidate[];
}

/**
 * Transport row budgets, one per report list: the bound a per-note cap cannot
 * provide, applied once at assembly. Every list is truncated by the same
 * `(score desc, path asc)` rule, and the metric records have their own budget
 * because they are one record per note, not one per candidate (A8, T-06-23).
 */
export interface TransportBudgets {
	readonly authorities: number;
	readonly centrality: number;
	readonly clustering: number;
	readonly cocitation: number;
	readonly mocSuggestions: number;
	readonly predictions: number;
	readonly similarities: number;
	readonly metrics: number;
}

/** One analysis pass rolled up: counters, density band and how the rank vector was produced. */
export interface AnalysisSummary {
	readonly notes: number;
	readonly edges: number;
	readonly density: number;
	readonly densityBand: string;
	readonly authorityCount: number;
	readonly pageRankMethod: PageRankMethod;
	readonly betweennessMethod: BetweennessMethod;
	/** Whole-graph clustering coefficient, rounded like every reported score. */
	readonly clusteringGlobal: number;
	readonly generatedAt: number;
}

/**
 * One whole analysis pass as plain data: the summary, the authority cut, the
 * per-note metric records and one truncation flag per list.
 *
 * Later plans extend this with their own lists (centrality, clustering,
 * co-citation, similarities, predictions, MOC suggestions); nothing is
 * declared before a plan can produce it.
 */
export interface AnalysisReport {
	readonly summary: AnalysisSummary;
	readonly authorities: readonly AuthorityRecord[];
	readonly metrics: readonly TopologicalMetricRecord[];
	readonly centrality: readonly CentralityRecord[];
	readonly clustering: readonly ClusteringRecord[];
	readonly cocitation: readonly CocitationRecord[];
	readonly similarities: readonly SimilarityRecord[];
	readonly predictions: readonly PredictionRecord[];
	/** One create-moc suggestion per 5+ member community; Phase 08 executes them. */
	readonly mocSuggestions: readonly MocSuggestion[];
	/** One flag per transport list: true only when that list's budget dropped rows. */
	readonly truncated: Readonly<Record<string, boolean>>;
}

/** Damping is a probability: the clamp range is part of the contract, not a tunable. */
const DAMPING_RANGE = { min: 0, max: 1 } as const;

/** Iteration cap bounds: at least one pass, never an unbounded payload value. */
const MAX_ITERATIONS_RANGE = { min: 1, max: 1000 } as const;

/** Clamps one numeric option into `[min, max]`; a non-finite value falls back to the default. */
function clampOption(value: number | undefined, fallback: number, min: number, max: number): number {
	if (value === undefined || !Number.isFinite(value)) return fallback;
	return Math.min(max, Math.max(min, value));
}

/**
 * Merges caller options over the injected constants and clamps every numeric
 * field into its documented range - a damping of 2 becomes 1, a negative
 * iteration cap becomes 1 - so no kernel ever reads an unbounded payload value.
 */
export function resolveAnalysisOptions(
	options: AnalysisOptions | undefined,
	constants: AnalysisConstants = DEFAULT_ANALYSIS_CONSTANTS,
): ResolvedAnalysisOptions {
	return {
		pageRankDamping: clampOption(
			options?.pageRankDamping,
			constants.pageRank.damping,
			DAMPING_RANGE.min,
			DAMPING_RANGE.max,
		),
		pageRankMaxIterations: clampOption(
			options?.pageRankMaxIterations,
			constants.pageRank.maxIterations,
			MAX_ITERATIONS_RANGE.min,
			MAX_ITERATIONS_RANGE.max,
		),
		now: options?.now ?? Date.now(),
	};
}
