/**
 * The one ranking helper every candidate list consumes: HTR over injected
 * component lookups and an injected weights object (the vector-weighted
 * variant), clamped at the boundary and ordered deterministically.
 */
import { compareCodeUnits } from '../detection/id';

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

/** The locked HTR weights (ANL-07). */
export const DEFAULT_HTR_WEIGHTS: HtrWeights = Object.freeze({
	similarity: 0,
	folderDepth: 0,
	centrality: 0,
});

/** RED stub: returns every candidate unscored and unsorted. */
export function rankCandidates(
	candidates: readonly Candidate[],
	lookup: RankingLookup,
	weights: HtrWeights = DEFAULT_HTR_WEIGHTS,
): RankedCandidate[] {
	void lookup;
	void weights;
	return candidates.map((item) => ({ ...item, score: 0 })).sort((a, b) => compareCodeUnits(a.path, b.path));
}
