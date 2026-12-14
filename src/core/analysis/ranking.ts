/**
 * The one ranking helper every candidate list consumes: HTR over injected
 * component lookups and an injected weights object (the vector-weighted
 * variant), clamped at the boundary and ordered deterministically.
 */
import { clamp01, round3 } from '../detection/constants';
import { compareCodeUnits } from '../detection/id';
import type { NoteFacts } from '../../model/noteFacts';

/** One candidate: the note path and its raw similarity to the source. */
export interface Candidate {
	readonly path: string;
	readonly similarity: number;
}

/** The HTR component weights; the default is the locked 0.5 / 0.2 / 0.3. */
export interface HtrWeights {
	readonly similarity: number;
	readonly folderDepth: number;
	readonly centrality: number;
}

/** The injected component lookups: Phase 9 can swap either without touching a call site. */
export interface RankingLookup {
	folderDepthScore(path: string): number;
	centralityScore(path: string): number;
}

/** A candidate plus its rounded HTR score. */
export interface RankedCandidate extends Candidate {
	readonly score: number;
}

/** The locked HTR weights (ANL-07): similarity-heavy, centrality second. */
export const DEFAULT_HTR_WEIGHTS: HtrWeights = Object.freeze({
	similarity: 0.5,
	folderDepth: 0.2,
	centrality: 0.3,
});

/** Hostile input is not a score: a non-finite number coerces to 0. */
function finiteOrZero(value: number): number {
	return Number.isFinite(value) ? value : 0;
}

/**
 * Scores every candidate with HTR and returns one deterministic order:
 * `(score desc, path asc)`.
 *
 * Every component is coerced from non-finite to 0 and clamped to 0..1, the
 * weights are coerced the same way, and the weighted sum is rounded once at
 * this record boundary - so no input produces a NaN score and equal scores
 * never reorder between runs (T-06-19, T-06-20).
 */
export function rankCandidates(
	candidates: readonly Candidate[],
	lookup: RankingLookup,
	weights: HtrWeights = DEFAULT_HTR_WEIGHTS,
): RankedCandidate[] {
	const similarityWeight = finiteOrZero(weights.similarity);
	const folderDepthWeight = finiteOrZero(weights.folderDepth);
	const centralityWeight = finiteOrZero(weights.centrality);
	return candidates
		.map((candidate) => ({
			...candidate,
			score: round3(
				similarityWeight * clamp01(finiteOrZero(candidate.similarity)) +
					folderDepthWeight * clamp01(finiteOrZero(lookup.folderDepthScore(candidate.path))) +
					centralityWeight * clamp01(finiteOrZero(lookup.centralityScore(candidate.path))),
			),
		}))
		.sort((a, b) => b.score - a.score || compareCodeUnits(a.path, b.path));
}

/** RED stub: always 0. */
export function folderDepthScore(folder: string, maxDepth: number): number {
	void folder;
	void maxDepth;
	return 0;
}

/** RED stub: always 0. */
export function centralityScore(value: number, maxValue: number): number {
	void value;
	void maxValue;
	return 0;
}

/** RED stub: every lookup returns 0. */
export function buildRankingLookup(
	notes: ReadonlyMap<string, NoteFacts>,
	centrality: ReadonlyMap<string, number>,
): RankingLookup {
	void notes;
	void centrality;
	return { folderDepthScore: () => 0, centralityScore: () => 0 };
}
