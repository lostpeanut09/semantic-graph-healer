import { describe, expect, it } from 'vitest';
import type { TypedEdge } from '../../../src/model/graph';
import { THREE_D_CONSTANTS, type LodConstants } from '../../../src/ui/3d/constants';
import {
	aggregateByCommunity,
	compareEdgePriority,
	planLod,
	sampleEdges,
	selectTier,
	type LodCounts,
	type LodTier,
} from '../../../src/ui/3d/lod';

const LOD = THREE_D_CONSTANTS.lod;

function counts(nodeCount: number, edgeCount = 0): LodCounts {
	return { nodeCount, edgeCount };
}

/** Shrunk or widened constants, so no test depends on the shipped numbers. */
function withConstants(overrides: Partial<LodConstants>): LodConstants {
	return { ...LOD, ...overrides };
}

/** Runs a count sequence through selectTier and returns how often the tier changed. */
function tierChanges(sequence: readonly number[], start: LodTier | null = null): number {
	let previous = start;
	let changes = 0;
	for (const nodeCount of sequence) {
		const tier = selectTier(counts(nodeCount), previous);
		if (previous !== null && tier !== previous) changes += 1;
		previous = tier;
	}
	return changes;
}

describe('selectTier', () => {
	it('switches at the exact thresholds when there is no previous tier', () => {
		expect(selectTier(counts(LOD.fullMaxNodes), null)).toBe('full');
		expect(selectTier(counts(LOD.fullMaxNodes + 1), null)).toBe('reduced');
		expect(selectTier(counts(LOD.reducedMaxNodes), null)).toBe('reduced');
		expect(selectTier(counts(LOD.reducedMaxNodes + 1), null)).toBe('aggregated');
	});

	it('stays in a tier inside the hysteresis margin and leaves only past it', () => {
		const up = LOD.fullMaxNodes * (1 + LOD.hysteresisRatio);
		const down = LOD.fullMaxNodes * (1 - LOD.hysteresisRatio);

		expect(selectTier(counts(LOD.fullMaxNodes + 100), 'full')).toBe('full');
		expect(selectTier(counts(up), 'full')).toBe('full');
		expect(selectTier(counts(up + 1), 'full')).toBe('reduced');
		expect(selectTier(counts(LOD.fullMaxNodes - 100), 'reduced')).toBe('reduced');
		expect(selectTier(counts(down), 'reduced')).toBe('reduced');
		expect(selectTier(counts(down - 1), 'reduced')).toBe('full');
	});

	it('crosses several tiers at once when the count jumps far past them', () => {
		expect(selectTier(counts(LOD.reducedMaxNodes * 2), 'full')).toBe('aggregated');
		expect(selectTier(counts(0), 'aggregated')).toBe('full');
	});

	it('changes tier at most once while the count jitters around a threshold', () => {
		const up = LOD.fullMaxNodes * (1 + LOD.hysteresisRatio);

		expect(tierChanges([up - 1, up + 1, up - 1, up + 1, up - 1, up + 1], 'full')).toBeLessThanOrEqual(1);
		expect(
			tierChanges([LOD.fullMaxNodes - 1, LOD.fullMaxNodes + 1, LOD.fullMaxNodes - 1, LOD.fullMaxNodes + 1]),
		).toBeLessThanOrEqual(1);
	});

	it('coerces non-finite and negative counts to zero and never lands above full', () => {
		for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -5]) {
			expect(selectTier(counts(bad), null)).toBe('full');
		}
		expect(selectTier(counts(Number.NaN, Number.NaN), 'aggregated')).toBe('full');
	});

	it('selects the aggregated tier for a 100k-node graph in a single call', () => {
		expect(selectTier(counts(100_000, 100_000), null)).toBe('aggregated');
	});

	it('reads every threshold and the margin from the injected constants', () => {
		const tiny = withConstants({ fullMaxNodes: 4, reducedMaxNodes: 8, hysteresisRatio: 0.5 });

		expect(selectTier(counts(4), null, tiny)).toBe('full');
		expect(selectTier(counts(5), null, tiny)).toBe('reduced');
		expect(selectTier(counts(9), null, tiny)).toBe('aggregated');
		expect(selectTier(counts(5), 'full', tiny)).toBe('full');
		expect(selectTier(counts(7), 'full', tiny)).toBe('reduced');
	});
});

describe('planLod', () => {
	it('drops nothing at full, drops labels at reduced and aggregates at aggregated', () => {
		const full = planLod(counts(LOD.fullMaxNodes), null);
		expect(full).toMatchObject({ tier: 'full', dropLabels: false, aggregate: false });
		expect(full.nodeLimit).toBe(LOD.maxVisibleNodes);
		expect(full.edgeLimit).toBe(LOD.maxVisibleEdges);

		expect(planLod(counts(LOD.fullMaxNodes + 1), null)).toMatchObject({
			tier: 'reduced',
			dropLabels: true,
			aggregate: false,
		});
		expect(planLod(counts(LOD.reducedMaxNodes + 1), null)).toMatchObject({
			tier: 'aggregated',
			dropLabels: true,
			aggregate: true,
		});
	});
});

function edge(overrides: Partial<TypedEdge> & { source: string }): TypedEdge {
	const base: TypedEdge = {
		source: overrides.source,
		target: overrides.target ?? null,
		kind: overrides.kind ?? 'explicit',
		confidence: overrides.confidence ?? 1,
		linktext: overrides.linktext ?? overrides.target ?? 'unresolved',
		provenance: overrides.provenance ?? 'body',
		resolved: overrides.resolved ?? overrides.target != null,
	};
	return overrides.unresolvedKind === undefined
		? base
		: { ...base, unresolvedKind: overrides.unresolvedKind };
}

function edgeKey(item: TypedEdge): string {
	return `${item.source}\u0000${item.kind}\u0000${item.confidence}\u0000${item.target ?? item.linktext}`;
}

describe('compareEdgePriority', () => {
	const fixture: readonly TypedEdge[] = [
		edge({ source: 'b.md', target: 'z.md', kind: 'ai_generated', confidence: 1 }),
		edge({ source: 'a.md', target: 'y.md', kind: 'explicit', confidence: 0.4 }),
		edge({ source: 'a.md', target: 'x.md', kind: 'explicit', confidence: 0.9 }),
		edge({ source: 'c.md', target: 'w.md', kind: 'inferred', confidence: 0.9 }),
		edge({ source: 'a.md', target: 'x.md', kind: 'explicit', confidence: 0.9, provenance: 'frontmatter' }),
	];

	it('is a total order: every permutation sorts to the same sequence', () => {
		const permutations: readonly (readonly TypedEdge[])[] = [
			fixture,
			[...fixture].reverse(),
			[fixture[3]!, fixture[0]!, fixture[4]!, fixture[2]!, fixture[1]!],
		];
		const sorted = permutations.map((permutation) =>
			[...permutation].sort(compareEdgePriority).map(edgeKey),
		);
		for (const sequence of sorted) expect(sequence).toEqual(sorted[0]);
	});

	it('ranks trustworthiness first: explicit, inferred, semantic, ai_generated', () => {
		const kinds = ['explicit', 'inferred', 'semantic', 'ai_generated'] as const;
		const byKind = kinds.map((kind) => edge({ source: 'n.md', target: 't.md', kind, confidence: 0.5 }));
		expect([...byKind].reverse().sort(compareEdgePriority).map((item) => item.kind)).toEqual([...kinds]);
	});

	it('orders by confidence descending within a kind, then source, then target or linktext', () => {
		const low = edge({ source: 'a.md', target: 'x.md', confidence: 0.2 });
		const high = edge({ source: 'z.md', target: 'x.md', confidence: 0.8 });
		expect(compareEdgePriority(high, low)).toBeLessThan(0);

		const sourceLate = edge({ source: 'b.md', target: 'x.md' });
		const sourceEarly = edge({ source: 'a.md', target: 'x.md' });
		expect(compareEdgePriority(sourceEarly, sourceLate)).toBeLessThan(0);

		const targetLate = edge({ source: 'a.md', target: 'z.md' });
		const targetEarly = edge({ source: 'a.md', target: 'y.md' });
		expect(compareEdgePriority(targetEarly, targetLate)).toBeLessThan(0);

		const dangling = edge({ source: 'a.md', linktext: 'aaa' });
		expect(compareEdgePriority(dangling, targetEarly)).toBeLessThan(0);
	});

	it('keeps a total order when confidence is not finite', () => {
		const nan = edge({ source: 'a.md', target: 'x.md', confidence: Number.NaN });
		const finite = edge({ source: 'a.md', target: 'x.md', confidence: 0 });

		expect(compareEdgePriority(finite, nan)).toBeLessThan(0);
		expect(compareEdgePriority(nan, nan)).toBe(0);
	});
});

describe('sampleEdges', () => {
	const fixture: readonly TypedEdge[] = Array.from({ length: 10 }, (_, index) =>
		edge({
			source: `n/${String(index).padStart(2, '0')}.md`,
			target: 't.md',
			kind: index % 2 === 0 ? 'explicit' : 'ai_generated',
			confidence: 1 - index / 20,
		}),
	);

	it('returns exactly min(length, limit) highest-priority edges in priority order', () => {
		const best = [...fixture].sort(compareEdgePriority).slice(0, 3).map(edgeKey);

		expect(sampleEdges(fixture, 3).map(edgeKey)).toEqual(best);
		expect(sampleEdges(fixture, 3)).toHaveLength(3);
		expect(sampleEdges(fixture, fixture.length + 5)).toHaveLength(fixture.length);
		expect(sampleEdges(fixture, 0)).toEqual([]);
		expect(sampleEdges([], 3)).toEqual([]);
	});

	it('is stable across permutations of the same edges', () => {
		const reversed = [...fixture].reverse();
		const shuffled = [...fixture].sort((a, b) => (a.source < b.source ? 1 : -1));

		expect(sampleEdges(reversed, 4).map(edgeKey)).toEqual(sampleEdges(fixture, 4).map(edgeKey));
		expect(sampleEdges(shuffled, 4).map(edgeKey)).toEqual(sampleEdges(fixture, 4).map(edgeKey));
	});
});

describe('aggregateByCommunity', () => {
	const nodes = ['a.md', 'b.md', 'c.md', 'd.md'];
	const communityByPath = new Map<string, number | null>([
		['a.md', 1],
		['b.md', 1],
		['c.md', 2],
	]);
	const edges = [
		edge({ source: 'a.md', target: 'b.md' }),
		edge({ source: 'a.md', target: 'c.md' }),
		edge({ source: 'b.md', target: 'c.md' }),
		edge({ source: 'a.md', target: 'd.md' }),
		edge({ source: 'c.md', target: 'd.md' }),
	];

	it('emits one node per community plus an unassigned bucket, summing members', () => {
		const result = aggregateByCommunity(nodes, edges, communityByPath, 10);

		expect(result.nodes).toEqual([
			{ key: 'community:1', community: 1, memberCount: 2 },
			{ key: 'community:2', community: 2, memberCount: 1 },
			{ key: 'unassigned', community: null, memberCount: 1 },
		]);
	});

	it('collapses inter-community edges into weighted, canonically ordered pairs', () => {
		const result = aggregateByCommunity(nodes, edges, communityByPath, 10);

		expect(result.edges).toEqual([
			{ source: 'community:1', target: 'community:2', weight: 2 },
			{ source: 'community:1', target: 'unassigned', weight: 1 },
			{ source: 'community:2', target: 'unassigned', weight: 1 },
		]);
	});

	it('respects the edge limit, keeps the heaviest, and is deep-equal across permutations', () => {
		expect(aggregateByCommunity(nodes, edges, communityByPath, 1).edges).toEqual([
			{ source: 'community:1', target: 'community:2', weight: 2 },
		]);

		const permuted = aggregateByCommunity(
			[...nodes].reverse(),
			[...edges].reverse(),
			new Map([...communityByPath].reverse()),
			10,
		);
		expect(permuted).toEqual(aggregateByCommunity(nodes, edges, communityByPath, 10));
	});

	it('bounds the aggregate against shrunk caps', () => {
		const tiny = withConstants({ maxVisibleNodes: 2, maxVisibleEdges: 1 });
		const result = aggregateByCommunity(nodes, edges, communityByPath, 999, tiny);

		expect(result.nodes.map((node) => node.key)).toEqual(['community:1', 'community:2']);
		expect(result.edges).toEqual([{ source: 'community:1', target: 'community:2', weight: 2 }]);
	});

	it('bounds visible nodes and edges for a 100k synthetic input', () => {
		const bigNodes = Array.from({ length: 100_000 }, (_, index) => `n/${String(index).padStart(6, '0')}.md`);
		const bigCommunities = new Map(bigNodes.map((path, index) => [path, index] as const));
		const bigEdges = bigNodes.map((path, index) =>
			edge({ source: path, target: bigNodes[(index * 7 + 1) % bigNodes.length]! }),
		);

		const plan = planLod({ nodeCount: bigNodes.length, edgeCount: bigEdges.length }, null);
		expect(plan.tier).toBe('aggregated');
		const result = aggregateByCommunity(bigNodes, bigEdges, bigCommunities, plan.edgeLimit);

		expect(result.nodes).toHaveLength(LOD.maxVisibleNodes);
		expect(result.edges.length).toBeLessThanOrEqual(LOD.maxVisibleEdges);
	});
});
