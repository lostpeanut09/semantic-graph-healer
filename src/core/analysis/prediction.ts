/**
 * Link prediction: the three neighbour-set indices blended after per-list
 * normalization and ordered through the one ranking helper (ANL-06).
 */
import type { RankingLookup } from './ranking';

/** One predicted link: the candidate path, all three component scores and their blend. */
export interface PredictionCandidate {
	readonly path: string;
	readonly jaccard: number;
	readonly adamicAdar: number;
	readonly resourceAllocation: number;
	readonly blended: number;
}

/** The blend weights applied to the normalized component columns. */
export interface PredictionWeights {
	readonly jaccard: number;
	readonly adamicAdar: number;
	readonly resourceAllocation: number;
}

/** Min-max normalizes one component column to 0..1. */
export function normalizeMinMax(values: readonly number[]): number[] {
	return values.map(() => 0);
}

/** Blends the normalized component columns into one score per candidate. */
export function blendCandidates(
	raw: readonly Omit<PredictionCandidate, 'blended'>[],
	lookup: RankingLookup,
	weights: PredictionWeights = { jaccard: 0, adamicAdar: 0, resourceAllocation: 0 },
): PredictionCandidate[] {
	void raw;
	void lookup;
	void weights;
	return [];
}
