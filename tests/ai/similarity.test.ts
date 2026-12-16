import { describe, expect, it } from 'vitest';
import {
	ANCHOR_THRESHOLD_DEFAULT,
	HUB_ANCHOR_CAP_DEFAULT,
	cosineSimilarity,
	hubAnchors,
	pairAnchorGate,
} from '../../src/ai/similarity';
import type { TopologicalMetricRecord } from '../../src/core/detection/types';

/**
 * Vector cosine + semantic anchors (AIS-11): pure finite-coerced cosine,
 * the pair-anchor short-circuit decision (below threshold -> REJECTED before
 * any model call; dimension mismatch is a typed miss, never fabricated),
 * and deterministic hub-anchor selection.
 */

describe('cosineSimilarity', () => {
	it('matches hand-computed values', () => {
		expect(cosineSimilarity([1, 0], [1, 0])).toBeCloseTo(1);
		expect(cosineSimilarity([1, 0], [0, 1])).toBeCloseTo(0);
		expect(cosineSimilarity([1, 1], [1, 0])).toBeCloseTo(Math.SQRT1_2);
		expect(cosineSimilarity([-1, 0], [1, 0])).toBeCloseTo(-1);
		expect(cosineSimilarity([3, 4], [4, 3])).toBeCloseTo(24 / 25);
	});

	it('accepts Float32Array vectors from the embedding port', () => {
		expect(cosineSimilarity(new Float32Array([1, 0]), new Float32Array([1, 0]))).toBeCloseTo(1);
	});

	it('returns 0 for mismatched dims and never NaN on zero or non-finite input', () => {
		expect(cosineSimilarity([1, 0], [1, 0, 0])).toBe(0);
		expect(cosineSimilarity([], [])).toBe(0);
		const zero = cosineSimilarity([0, 0], [1, 1]);
		expect(zero).toBe(0);
		expect(Number.isNaN(zero)).toBe(false);
		// Non-finite entries coerce to 0 instead of poisoning the score.
		expect(cosineSimilarity([Number.NaN, 1], [0, 1])).toBeCloseTo(1);
		expect(Number.isNaN(cosineSimilarity([Infinity, 1], [1, 1]))).toBe(false);
	});
});

describe('pairAnchorGate', () => {
	it('pins the starting threshold constant [ASSUMED A3]', () => {
		expect(ANCHOR_THRESHOLD_DEFAULT).toBe(0.4);
	});

	it('rejects below the default threshold, naming the cosine', () => {
		const decision = pairAnchorGate([1, 0], [0, 1]);
		expect(decision.kind).toBe('reject');
		if (decision.kind === 'reject') {
			expect(decision.cosine).toBeCloseTo(0);
			expect(decision.threshold).toBe(ANCHOR_THRESHOLD_DEFAULT);
		}
	});

	it('proceeds at or above the threshold', () => {
		const a = [1, 1];
		const b = [1, 0];
		const atThreshold = pairAnchorGate(a, b, cosineSimilarity(a, b));
		expect(atThreshold.kind).toBe('proceed');
		expect(pairAnchorGate([1, 0], [1, 0]).kind).toBe('proceed');
		// The same pair under a higher custom threshold rejects.
		expect(pairAnchorGate(a, b, 0.8).kind).toBe('reject');
	});

	it('skips (typed miss) on mismatched dims instead of fabricating a score', () => {
		const decision = pairAnchorGate([1, 0], [1, 0, 0]);
		expect(decision.kind).toBe('skip');
		if (decision.kind === 'skip') expect(decision.cosine).toBeNull();
	});
});

function metric(path: string, pageRank?: number, community: number | null = null): TopologicalMetricRecord {
	return {
		path,
		inDegree: 0,
		outDegree: 0,
		degree: 0,
		community,
		...(pageRank === undefined ? {} : { pageRank }),
	};
}

describe('hubAnchors', () => {
	it('selects top-PageRank paths deterministically (score desc, path asc)', () => {
		const records = [
			metric('b.md', 0.5),
			metric('a.md', 0.5),
			metric('c.md', 0.9),
			metric('d.md', 0.1),
		];
		expect(hubAnchors(records)).toEqual(['c.md', 'a.md', 'b.md', 'd.md']);
		// Input order never changes the selection.
		expect(hubAnchors([...records].reverse())).toEqual(['c.md', 'a.md', 'b.md', 'd.md']);
	});

	it('respects the cap and treats missing/non-finite PageRank as zero', () => {
		const records = [
			metric('none.md'),
			metric('nan.md', Number.NaN),
			metric('top.md', 0.3),
			metric('mid.md', 0.2),
		];
		expect(hubAnchors(records, 2)).toEqual(['top.md', 'mid.md']);
		expect(hubAnchors(records, 0)).toEqual([]);
		expect(hubAnchors(records, -5)).toEqual([]);
	});

	it('pins a default cap', () => {
		expect(HUB_ANCHOR_CAP_DEFAULT).toBeGreaterThan(0);
		const records = Array.from({ length: 30 }, (_, i) =>
			metric(`n${String(i).padStart(2, '0')}.md`, i / 100),
		);
		expect(hubAnchors(records)).toHaveLength(HUB_ANCHOR_CAP_DEFAULT);
	});
});
