import { describe, expect, it } from 'vitest';
import {
	buildRankingLookup,
	centralityScore,
	DEFAULT_HTR_WEIGHTS,
	folderDepthScore,
	rankCandidates,
	type Candidate,
	type HtrWeights,
	type RankingLookup,
} from '../../../src/core/analysis/ranking';
import type { NoteFacts } from '../../../src/model/noteFacts';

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

/** A NoteFacts entry where only the folder matters to ranking. */
function noteFacts(path: string, folder: string): NoteFacts {
	return {
		path,
		name: path.replace(/\.md$/, ''),
		folder,
		tags: [],
		headings: [],
		frontmatter: { multiValueKeys: [], scalars: {} },
		mtime: 0,
	};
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

	it('orders by the raw weighted sum, not the rounded score', () => {
		const weights: HtrWeights = { similarity: 1, folderDepth: 0, centrality: 0 };
		// Both round to 0.123, but b.md has the larger raw score: the path
		// tie-break must only decide genuinely equal scores.
		const ranked = rankCandidates(
			[candidate('a.md', 0.1233), candidate('b.md', 0.1234)],
			lookup(),
			weights,
		);
		expect(ranked.map((row) => row.path)).toEqual(['b.md', 'a.md']);
		expect(ranked.map((row) => row.score)).toEqual([0.123, 0.123]);
	});
});

describe('folderDepthScore', () => {
	it('maps depths 0, 1 and 2 to 0, 0.5 and 1 at maxDepth 2', () => {
		expect(folderDepthScore('', 2)).toBe(0);
		expect(folderDepthScore('projects', 2)).toBe(0.5);
		expect(folderDepthScore('projects/sub', 2)).toBe(1);
	});

	it('scores 0 for every note when the folder set is empty (maxDepth 0)', () => {
		expect(folderDepthScore('projects/sub', 0)).toBe(0);
		expect(folderDepthScore('', 0)).toBe(0);
	});

	it('clamps a folder deeper than maxDepth to 1', () => {
		expect(folderDepthScore('a/b/c', 2)).toBe(1);
	});
});

describe('centralityScore', () => {
	it('is the rank value over the maximum rank', () => {
		expect(centralityScore(5, 10)).toBe(0.5);
		expect(centralityScore(10, 10)).toBe(1);
	});

	it('scores 0 when the maximum rank is 0', () => {
		expect(centralityScore(0, 0)).toBe(0);
		expect(centralityScore(3, 0)).toBe(0);
	});

	it('clamps to 0..1', () => {
		expect(centralityScore(20, 10)).toBe(1);
		expect(centralityScore(-5, 10)).toBe(0);
	});
});

describe('buildRankingLookup', () => {
	it('scores the root note 0 and the deepest folder 1', () => {
		const notes = new Map([
			['root.md', noteFacts('root.md', '')],
			['one.md', noteFacts('one.md', 'projects')],
			['two.md', noteFacts('two.md', 'projects/sub')],
		]);
		const centrality = new Map([
			['root.md', 1],
			['one.md', 2],
			['two.md', 4],
		]);
		const built = buildRankingLookup(notes, centrality);
		expect(built.folderDepthScore('root.md')).toBe(0);
		expect(built.folderDepthScore('one.md')).toBe(0.5);
		expect(built.folderDepthScore('two.md')).toBe(1);
		expect(built.centralityScore('root.md')).toBe(0.25);
		expect(built.centralityScore('two.md')).toBe(1);
	});

	it('returns 0 and finite for every note of an empty vault', () => {
		const built = buildRankingLookup(new Map(), new Map());
		expect(built.folderDepthScore('ghost.md')).toBe(0);
		expect(built.centralityScore('ghost.md')).toBe(0);
		expect(Number.isFinite(built.folderDepthScore('ghost.md'))).toBe(true);
		expect(Number.isFinite(built.centralityScore('ghost.md'))).toBe(true);
	});

	it('scores every note 0 when all centrality values are 0', () => {
		const notes = new Map([['a.md', noteFacts('a.md', 'x')]]);
		const built = buildRankingLookup(notes, new Map([['a.md', 0]]));
		expect(built.centralityScore('a.md')).toBe(0);
	});
});
