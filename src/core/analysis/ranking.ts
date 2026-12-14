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
 * weights are coerced the same way, and the list is ordered by the raw weighted
 * sum - rounding happens once, when the record is emitted - so no input
 * produces a NaN score, equal scores never reorder between runs, and two
 * candidates that round to the same score keep their true order (T-06-19,
 * T-06-20).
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
			candidate,
			raw:
				similarityWeight * clamp01(finiteOrZero(candidate.similarity)) +
				folderDepthWeight * clamp01(finiteOrZero(lookup.folderDepthScore(candidate.path))) +
				centralityWeight * clamp01(finiteOrZero(lookup.centralityScore(candidate.path))),
		}))
		.sort((a, b) => b.raw - a.raw || compareCodeUnits(a.candidate.path, b.candidate.path))
		.map(({ candidate, raw }) => ({ ...candidate, score: round3(raw) }));
}

/** Depth of a POSIX folder path: the number of non-empty segments ('' is 0). */
function folderDepth(folder: string): number {
	return folder.split('/').filter((segment) => segment.length > 0).length;
}

/**
 * The default folder-depth component (A9): absolute depth over the vault's
 * maximum depth, clamped to 0..1. A zero or non-finite maximum scores every
 * note 0 instead of dividing by zero.
 */
export function folderDepthScore(folder: string, maxDepth: number): number {
	if (!(maxDepth > 0)) return 0;
	return clamp01(folderDepth(folder) / maxDepth);
}

/**
 * The default centrality component (A10): a rank value over the maximum rank,
 * clamped to 0..1. A zero or non-finite maximum scores every note 0, and a
 * non-finite value is coerced to 0 first - no division ever yields NaN.
 */
export function centralityScore(value: number, maxValue: number): number {
	if (!(maxValue > 0)) return 0;
	return clamp01(finiteOrZero(value) / maxValue);
}

/**
 * The default lookup over one vault snapshot: folder depth from NoteFacts and
 * centrality from a rank map. Both maxima are computed once, and only from
 * finite centrality values, so an empty or hostile vault yields finite zeros.
 */
export function buildRankingLookup(
	notes: ReadonlyMap<string, NoteFacts>,
	centrality: ReadonlyMap<string, number>,
): RankingLookup {
	let maxDepth = 0;
	for (const facts of notes.values()) maxDepth = Math.max(maxDepth, folderDepth(facts.folder));
	let maxRank = 0;
	for (const value of centrality.values()) {
		if (Number.isFinite(value)) maxRank = Math.max(maxRank, value);
	}
	return {
		folderDepthScore: (path) => folderDepthScore(notes.get(path)?.folder ?? '', maxDepth),
		centralityScore: (path) => centralityScore(centrality.get(path) ?? 0, maxRank),
	};
}
