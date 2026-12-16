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
import { compareCodeUnits } from '../model/hash';

/** Pair-anchor starting threshold `[ASSUMED A3]` (old Stage-0 default). */
export const ANCHOR_THRESHOLD_DEFAULT = 0.4;

/** Default hub-anchor count: top-PageRank representatives seeding discovery. */
export const HUB_ANCHOR_CAP_DEFAULT = 20;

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

/** Decides whether a note pair may reach the tribunal models. */
export function pairAnchorGate(
	source: ArrayLike<number>,
	target: ArrayLike<number>,
	threshold: number = ANCHOR_THRESHOLD_DEFAULT,
): AnchorDecision {
	const resolved = Number.isFinite(threshold) ? threshold : ANCHOR_THRESHOLD_DEFAULT;
	if (source.length !== target.length || source.length === 0) {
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
