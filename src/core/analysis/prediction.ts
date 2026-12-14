/**
 * Link prediction: the three neighbour-set indices blended after per-list
 * min-max normalization and ordered through the one ranking helper (ANL-06).
 *
 * Normalizing each component column within the note's candidate list is what
 * keeps the unbounded Adamic-Adar from drowning Jaccard (A11): every column
 * spans 0..1 before the fixed 0.35/0.35/0.30 weights apply, and a flat column
 * normalizes to zeros instead of dividing by a zero range (T-06-16).
 */
import { DEFAULT_ANALYSIS_CONSTANTS } from './constants';
import { rankCandidates, type Candidate, type RankingLookup } from './ranking';

/** One predicted link: the candidate path, all three raw component scores and their blend. */
export interface PredictionCandidate {
	readonly path: string;
	readonly jaccard: number;
	readonly adamicAdar: number;
	readonly resourceAllocation: number;
	readonly blended: number;
}

/** The blend weights applied to the normalized component columns (ANL-06's fixed 0.35/0.35/0.30). */
export interface PredictionWeights {
	readonly jaccard: number;
	readonly adamicAdar: number;
	readonly resourceAllocation: number;
}

/** Hostile input is not a score: a non-finite number coerces to 0. */
function finiteOrZero(value: number): number {
	return Number.isFinite(value) ? value : 0;
}

/**
 * Min-max normalizes one component column to 0..1. Non-finite entries are
 * coerced to 0 first, and a flat (zero-range) list returns all zeros - never a
 * division by zero, never a NaN (T-06-16).
 */
export function normalizeMinMax(values: readonly number[]): number[] {
	if (values.length === 0) return [];
	const coerced = values.map(finiteOrZero);
	let min = coerced[0]!;
	let max = coerced[0]!;
	for (const value of coerced) {
		if (value < min) min = value;
		if (value > max) max = value;
	}
	const range = max - min;
	if (!(range > 0)) return coerced.map(() => 0);
	return coerced.map((value) => (value - min) / range);
}

/**
 * Blends the raw component columns into one score per candidate: each column
 * is min-max normalized within the list, weighted by the fixed ANL-06 blend,
 * and the rows are reordered by `rankCandidates` (similarity = the blend), so
 * the (score desc, path asc) tie-break is the ranking helper's, not a local
 * sort. The raw components stay on every row so a suggestion can explain
 * itself; rounding happens at the report boundary.
 */
export function blendCandidates(
	raw: readonly Omit<PredictionCandidate, 'blended'>[],
	lookup: RankingLookup,
	weights: PredictionWeights = DEFAULT_ANALYSIS_CONSTANTS.predictionWeights,
): PredictionCandidate[] {
	if (raw.length === 0) return [];
	const jaccard = normalizeMinMax(raw.map((row) => row.jaccard));
	const adamicAdar = normalizeMinMax(raw.map((row) => row.adamicAdar));
	const resourceAllocation = normalizeMinMax(raw.map((row) => row.resourceAllocation));
	const jaccardWeight = finiteOrZero(weights.jaccard);
	const adamicAdarWeight = finiteOrZero(weights.adamicAdar);
	const resourceAllocationWeight = finiteOrZero(weights.resourceAllocation);
	const rows: PredictionCandidate[] = raw.map((row, position) => ({
		...row,
		blended:
			jaccardWeight * jaccard[position]! +
			adamicAdarWeight * adamicAdar[position]! +
			resourceAllocationWeight * resourceAllocation[position]!,
	}));
	const byPath = new Map(rows.map((row) => [row.path, row]));
	const candidates: Candidate[] = rows.map((row) => ({ path: row.path, similarity: row.blended }));
	return rankCandidates(candidates, lookup).map((ranked) => byPath.get(ranked.path)!);
}
