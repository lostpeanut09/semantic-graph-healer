/**
 * Vector cosine and semantic anchors (AIS-11): pure, finite-coerced cosine
 * over embedding vectors, the pair-anchor short-circuit decision the
 * tribunal consults before any model call, and deterministic hub-anchor
 * selection for proximity discovery. This module imports no Obsidian API
 * and stays portable to the analysis worker (plan 10-05).
 *
 * The threshold is the old project's Stage-0 default, pinned as a starting
 * constant `[ASSUMED A3]` until measured on the test vault: a pair whose
 * cosine falls below it is semantically unrelated and never reaches the
 * models. Dimension mismatches are typed misses (`skip`), never fabricated
 * scores.
 */
import { finiteOrZero } from '../core/detection/constants';
import type { TopologicalMetricRecord } from '../core/detection/types';
import { runChunked, type ChunkOptions } from '../core/index/yieldToMain';
import { compareCodeUnits } from '../model/hash';

/** Pair-anchor starting threshold `[ASSUMED A3]` (old Stage-0 default). */
export const ANCHOR_THRESHOLD_DEFAULT = 0.4;

/** Default hub-anchor count: top-PageRank representatives seeding discovery. */
export const HUB_ANCHOR_CAP_DEFAULT = 20;

/** Hard cap on candidates scored per top-k call (input order); all-pairs is never computed. */
export const SEMANTIC_CANDIDATE_CAP = 512;

/**
 * Cosine similarity in [-1, 1] over two equal-length vectors. Non-finite
 * entries coerce to 0 (the shared finite discipline); empty, mismatched or
 * zero-norm inputs return 0 - never NaN.
 */
export function cosineSimilarity(a: ArrayLike<number>, b: ArrayLike<number>): number {
	if (a.length !== b.length || a.length === 0) return 0;
	let dot = 0;
	let normA = 0;
	let normB = 0;
	for (let i = 0; i < a.length; i += 1) {
		const x = finiteOrZero(a[i]);
		const y = finiteOrZero(b[i]);
		dot += x * y;
		normA += x * x;
		normB += y * y;
	}
	if (normA <= 0 || normB <= 0) return 0;
	return finiteOrZero(Math.max(-1, Math.min(1, dot / Math.sqrt(normA * normB))));
}

/** The pair-anchor decision: reject below threshold, proceed at/above, skip on a typed miss. */
export type AnchorDecision =
	| { kind: 'reject'; cosine: number; threshold: number }
	| { kind: 'proceed'; cosine: number; threshold: number }
	| { kind: 'skip'; cosine: null; threshold: number };

/** Whether a vector has no usable direction (empty handled by callers; zero norm here). */
function hasZeroNorm(vector: ArrayLike<number>): boolean {
	let norm = 0;
	for (let i = 0; i < vector.length; i += 1) {
		const entry = finiteOrZero(vector[i]);
		norm += entry * entry;
	}
	return norm <= 0;
}

/** Decides whether a note pair may reach the tribunal models. */
export function pairAnchorGate(
	source: ArrayLike<number>,
	target: ArrayLike<number>,
	threshold: number = ANCHOR_THRESHOLD_DEFAULT,
): AnchorDecision {
	const resolved = Number.isFinite(threshold) ? threshold : ANCHOR_THRESHOLD_DEFAULT;
	// Zero-norm vectors have no direction: cosine would fabricate 0 and
	// manufacture a REJECTED verdict, so they skip like mismatched dims.
	if (
		source.length !== target.length ||
		source.length === 0 ||
		hasZeroNorm(source) ||
		hasZeroNorm(target)
	) {
		return { kind: 'skip', cosine: null, threshold: resolved };
	}
	const cosine = cosineSimilarity(source, target);
	return cosine < resolved
		? { kind: 'reject', cosine, threshold: resolved }
		: { kind: 'proceed', cosine, threshold: resolved };
}

/**
 * Hub anchors: the highest-PageRank metric records (topical authorities and
 * community representatives surface here first), ordered score-desc then
 * path-asc so selection is deterministic, capped at `cap` entries. Missing
 * or non-finite PageRank scores 0.
 */
export function hubAnchors(
	metrics: readonly TopologicalMetricRecord[],
	cap: number = HUB_ANCHOR_CAP_DEFAULT,
): string[] {
	const limit = Number.isFinite(cap)
		? Math.max(0, Math.floor(cap))
		: HUB_ANCHOR_CAP_DEFAULT;
	const ranked = [...metrics].sort((x, y) => {
		const byScore = finiteOrZero(y.pageRank) - finiteOrZero(x.pageRank);
		return byScore !== 0 ? byScore : compareCodeUnits(x.path, y.path);
	});
	return ranked.slice(0, limit).map((record) => record.path);
}

/** One candidate vector for {@link cosineTopK}. */
export interface TopKCandidate {
	readonly path: string;
	readonly vector: ArrayLike<number>;
}

/** One scored candidate: raw cosine in [-1, 1], finite-coerced. */
export interface ScoredCandidate {
	readonly path: string;
	readonly score: number;
}

/** Options for {@link cosineTopK}: the candidate cap and the chunk deps. */
export interface CosineTopKOptions {
	/** Candidates considered, in input order (default {@link SEMANTIC_CANDIDATE_CAP}). */
	cap?: number;
	/** Cooperative-yield seams forwarded to `runChunked` (8 ms budget by default). */
	chunk?: ChunkOptions;
}

/**
 * Chunked cosine top-k over an anchored candidate subset: at most `cap`
 * candidates (input order - the caller owns prioritization) are scored in
 * `runChunked` slices, dimension-mismatched or empty vectors are skipped as
 * typed misses (never scored), and the result is ordered score-desc then
 * path-asc. This is the worker-portable pure-math core of proximity
 * discovery; all-pairs scoring is never computed here.
 */
export async function cosineTopK(
	query: ArrayLike<number>,
	candidates: readonly TopKCandidate[],
	k: number,
	options: CosineTopKOptions = {},
): Promise<ScoredCandidate[]> {
	const limit = Number.isFinite(k) ? Math.max(0, Math.floor(k)) : 0;
	if (limit === 0 || query.length === 0) return [];
	const cap = Number.isFinite(options.cap)
		? Math.max(0, Math.floor(options.cap as number))
		: SEMANTIC_CANDIDATE_CAP;
	const bounded = candidates
		.slice(0, cap)
		.filter((candidate) => candidate.vector.length === query.length);
	const scored: ScoredCandidate[] = [];
	await runChunked(
		bounded,
		(candidate) => {
			scored.push({ path: candidate.path, score: cosineSimilarity(query, candidate.vector) });
		},
		options.chunk ?? {},
	);
	scored.sort((x, y) => y.score - x.score || compareCodeUnits(x.path, y.path));
	return scored.slice(0, limit);
}

/**
 * The component-wise mean of the usable vectors (non-empty, sharing the
 * first usable length; entries finite-coerced), or null when there is no
 * usable vector. Community centroids for cross-thematic pairing.
 */
export function centroidOf(vectors: readonly ArrayLike<number>[]): Float32Array | null {
	const usable = vectors.filter((vector) => vector.length > 0);
	if (usable.length === 0) return null;
	const dims = (usable[0] as ArrayLike<number>).length;
	const matching = usable.filter((vector) => vector.length === dims);
	const sums = new Float32Array(dims);
	for (const vector of matching) {
		for (let i = 0; i < dims; i += 1) sums[i] = (sums[i] as number) + finiteOrZero(vector[i]);
	}
	return Float32Array.from(sums, (value) => value / matching.length);
}
