import { describe, expect, it } from 'vitest';
import {
	ANCHOR_THRESHOLD_DEFAULT,
	HUB_ANCHOR_CAP_DEFAULT,
	SEMANTIC_CANDIDATE_CAP,
	centroidOf,
	cosineSimilarity,
	cosineTopK,
	hubAnchors,
	pairAnchorGate,
	type TopKCandidate,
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

	it('skips (typed miss) on zero-norm vectors instead of rejecting on a fabricated 0', () => {
		const decision = pairAnchorGate([0, 0], [1, 0]);
		expect(decision.kind).toBe('skip');
		if (decision.kind === 'skip') expect(decision.cosine).toBeNull();
		expect(pairAnchorGate([1, 0], [0, 0]).kind).toBe('skip');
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

/** Independent brute-force cosine used as the top-k oracle (no library reuse). */
function oracleCosine(a: readonly number[], b: readonly number[]): number {
	let dot = 0;
	let na = 0;
	let nb = 0;
	for (let i = 0; i < a.length; i += 1) {
		const x = a[i] ?? 0;
		const y = b[i] ?? 0;
		dot += x * y;
		na += x * x;
		nb += y * y;
	}
	return na === 0 || nb === 0 ? 0 : dot / Math.sqrt(na * nb);
}

function oracleTopK(
	query: readonly number[],
	candidates: readonly TopKCandidate[],
	k: number,
	cap: number = SEMANTIC_CANDIDATE_CAP,
): { path: string; score: number }[] {
	return candidates
		.slice(0, cap)
		.filter((candidate) => candidate.vector.length === query.length && query.length > 0)
		.map((candidate) => ({ path: candidate.path, score: oracleCosine(query, Array.from(candidate.vector)) }))
		.sort((x, y) => y.score - x.score || (x.path < y.path ? -1 : x.path > y.path ? 1 : 0))
		.slice(0, Math.max(0, k));
}

/** Deterministic pseudo-random unit-ish vectors (seeded LCG, no Math.random). */
function fixtureCandidates(count: number, dims: number): TopKCandidate[] {
	let state = 123456789;
	const next = (): number => {
		state = (state * 1103515245 + 12345) % 2147483648;
		return state / 2147483648 - 0.5;
	};
	return Array.from({ length: count }, (_, i) => ({
		path: `notes/n${String(i).padStart(3, '0')}.md`,
		vector: Array.from({ length: dims }, () => next()),
	}));
}

describe('cosineTopK', () => {
	it('matches an independently computed brute-force top-k', async () => {
		const query = [0.3, -0.7, 0.9, 0.1];
		const candidates = fixtureCandidates(40, 4);
		const expected = oracleTopK(query, candidates, 5);
		const actual = await cosineTopK(query, candidates, 5);
		expect(actual.map((entry) => entry.path)).toEqual(expected.map((entry) => entry.path));
		for (let i = 0; i < expected.length; i += 1) {
			expect(actual[i]?.score).toBeCloseTo(expected[i]?.score ?? Number.NaN, 10);
		}
	});

	it('respects the 512 candidate cap in input order', async () => {
		const query = [1, 0, 0];
		const candidates = fixtureCandidates(600, 3);
		// The best-matching vector overall sits past the cap and must be ignored.
		candidates[599] = { path: 'notes/late.md', vector: [1, 0, 0] };
		const actual = await cosineTopK(query, candidates, 5);
		const expected = oracleTopK(query, candidates, 5);
		expect(actual.map((entry) => entry.path)).toEqual(expected.map((entry) => entry.path));
		expect(actual.map((entry) => entry.path)).not.toContain('notes/late.md');
		expect(SEMANTIC_CANDIDATE_CAP).toBe(512);
	});

	it('slices execution through the injected chunk deps on a large fixture', async () => {
		const query = [1, 1];
		const candidates = fixtureCandidates(120, 2);
		let yields = 0;
		const actual = await cosineTopK(query, candidates, 3, {
			chunk: {
				budgetMs: 0,
				now: () => 0,
				yield: async () => {
					yields += 1;
				},
			},
		});
		expect(yields).toBeGreaterThan(0);
		expect(actual.map((entry) => entry.path)).toEqual(
			oracleTopK(query, candidates, 3).map((entry) => entry.path),
		);
	});

	it('skips dimension-mismatched vectors instead of scoring them', async () => {
		const actual = await cosineTopK(
			[1, 0],
			[
				{ path: 'good.md', vector: [1, 0] },
				{ path: 'wrong-dims.md', vector: [1, 0, 0] },
				{ path: 'empty.md', vector: [] },
			],
			5,
		);
		expect(actual.map((entry) => entry.path)).toEqual(['good.md']);
	});

	it('returns an empty list for k <= 0 and ranks score-desc then path-asc on ties', async () => {
		const candidates: TopKCandidate[] = [
			{ path: 'b.md', vector: [1, 0] },
			{ path: 'a.md', vector: [1, 0] },
		];
		expect(await cosineTopK([1, 0], candidates, 0)).toEqual([]);
		expect(await cosineTopK([1, 0], candidates, -3)).toEqual([]);
		const ranked = await cosineTopK([1, 0], candidates, 5);
		expect(ranked.map((entry) => entry.path)).toEqual(['a.md', 'b.md']);
	});
});

describe('centroidOf', () => {
	it('averages equal-length vectors', () => {
		expect(centroidOf([[1, 0], [0, 1]])).toEqual(new Float32Array([0.5, 0.5]));
		expect(centroidOf([[2, 4]])).toEqual(new Float32Array([2, 4]));
	});

	it('skips mismatched lengths and returns null for no usable vector', () => {
		expect(centroidOf([])).toBeNull();
		expect(centroidOf([[], []])).toBeNull();
		expect(centroidOf([[1, 0], [1, 0, 0]])).toEqual(new Float32Array([1, 0]));
	});
});
