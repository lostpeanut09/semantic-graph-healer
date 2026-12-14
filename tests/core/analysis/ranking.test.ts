import { describe, expect, it } from 'vitest';
import {
	DEFAULT_HTR_WEIGHTS,
	rankCandidates,
	type Candidate,
	type HtrWeights,
	type RankingLookup,
} from '../../../src/core/analysis/ranking';

/**
 * ranking.test.ts - the HTR helper every candidate list consumes: injected
 * lookups and weights, clamped components, and one deterministic order.
 */

/** A lookup whose components default to zero, overridden per test. */
function lookup(overrides: Partial<RankingLookup> = {}): RankingLookup {
	return {
		folderDepthScore: () => 0,
		centralityScore: () => 0,
		...overrides,
	};
}

/** One candidate carrying only its path and raw similarity. */
function candidate(path: string, similarity: number): Candidate {
	return { path, similarity };
}

describe('rankCandidates', () => {
	it('defaults to the locked 0.5 / 0.2 / 0.3 HTR weights', () => {
		expect(DEFAULT_HTR_WEIGHTS).toEqual({ similarity: 0.5, folderDepth: 0.2, centrality: 0.3 });
	});

	it('orders by similarity alone when only the similarity weight is non-zero', () => {
		const weights: HtrWeights = { similarity: 1, folderDepth: 0, centrality: 0 };
		const ranked = rankCandidates(
			[candidate('a.md', 0.2), candidate('b.md', 0.9), candidate('c.md', 0.5)],
			lookup({ folderDepthScore: () => 1, centralityScore: () => 1 }),
			weights,
		);
		expect(ranked.map((row) => row.path)).toEqual(['b.md', 'c.md', 'a.md']);
	});

	it('breaks equal scores by path in code units', () => {
		const ranked = rankCandidates([candidate('b.md', 0.5), candidate('a.md', 0.5)], lookup());
		expect(ranked.map((row) => row.path)).toEqual(['a.md', 'b.md']);
	});

	it('clamps a similarity above 1 to 1', () => {
		const [row] = rankCandidates([candidate('a.md', 2)], lookup(), {
			similarity: 1,
			folderDepth: 0,
			centrality: 0,
		});
		expect(row!.score).toBe(1);
	});

	it('clamps a negative similarity to 0', () => {
		const [row] = rankCandidates([candidate('a.md', -1)], lookup(), {
			similarity: 1,
			folderDepth: 0,
			centrality: 0,
		});
		expect(row!.score).toBe(0);
	});

	it('treats a NaN component as 0 and keeps the score finite', () => {
		const ranked = rankCandidates(
			[candidate('a.md', Number.NaN), candidate('b.md', 0.4)],
			lookup({ folderDepthScore: () => Number.NaN, centralityScore: () => Number.NaN }),
			{ similarity: 1, folderDepth: 1, centrality: 1 },
		);
		for (const row of ranked) expect(Number.isFinite(row.score)).toBe(true);
		expect(ranked.find((row) => row.path === 'a.md')!.score).toBe(0);
		expect(ranked.find((row) => row.path === 'b.md')!.score).toBe(0.4);
	});

	it('rounds the final score to three decimals', () => {
		const [row] = rankCandidates([candidate('a.md', 1 / 3)], lookup(), {
			similarity: 1,
			folderDepth: 0,
			centrality: 0,
		});
		expect(row!.score).toBe(0.333);
	});

	it('combines the three weighted components', () => {
		const [row] = rankCandidates(
			[candidate('a.md', 0.5)],
			lookup({ folderDepthScore: () => 0.5, centralityScore: () => 1 }),
		);
		// 0.5 * 0.5 + 0.2 * 0.5 + 0.3 * 1 = 0.65
		expect(row!.score).toBe(0.65);
	});
});
