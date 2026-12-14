import { describe, expect, it } from 'vitest';
import {
	aggregateLevel,
	canonicalizeLabels,
	detectCommunities,
	localMoving,
	MAX_LOUVAIN_LEVELS,
	modularityOf,
	type WeightedGraph,
} from '../../../src/core/detection/communities';
import { projectUndirected } from '../../../src/core/analysis/projection';
import { createGraphView, type GraphView } from '../../../src/core/detection/graphView';
import { compareCodeUnits } from '../../../src/core/detection/id';
import type { TypedEdge } from '../../../src/model/graph';
import { applyDelta, createAnalysisState, type AnalysisState } from '../../../src/workers/analysisCore';

/**
 * communities.test.ts - the deterministic community partition: modularity local
 * moving over sorted notes, canonical labels by smallest member path, and
 * identical output under shuffled insertion order.
 */

/** An adapter-shaped resolved note edge with every field defaulted. */
function edge(source: string, target: string): TypedEdge {
	return {
		source,
		target,
		kind: 'explicit',
		confidence: 1,
		linktext: target.replace(/\.md$/, ''),
		provenance: 'body',
		resolved: true,
	};
}

/** Indexes edges into a fresh AnalysisState, registering every endpoint plus the isolated notes. */
function stateOf(edges: readonly TypedEdge[], isolated: readonly string[] = []): AnalysisState {
	const bySource = new Map<string, TypedEdge[]>();
	const register = (path: string): void => {
		if (!bySource.has(path)) bySource.set(path, []);
	};
	for (const record of edges) {
		register(record.source);
		if (record.target !== null) register(record.target);
		bySource.get(record.source)?.push(record);
	}
	for (const path of isolated) register(path);
	const state = createAnalysisState();
	applyDelta(state, {
		upserts: [...bySource].map(([path, list]) => ({ path, edges: list })),
		deletes: [],
	});
	return state;
}

/** The note-only view over the indexed edges. */
function viewOf(edges: readonly TypedEdge[], isolated: readonly string[] = []): GraphView {
	return createGraphView(stateOf(edges, isolated));
}

/** Runs the community partition over the indexed edges. */
function communitiesOf(
	edges: readonly TypedEdge[],
	isolated: readonly string[] = [],
): Map<string, number> {
	return detectCommunities(viewOf(edges, isolated));
}

/** Community groups as sorted member lists, in canonical index order. */
function groupsOf(labels: ReadonlyMap<string, number>): string[][] {
	const groups = new Map<number, string[]>();
	for (const [note, label] of labels) {
		const members = groups.get(label) ?? [];
		members.push(note);
		groups.set(label, members);
	}
	return [...groups.entries()]
		.sort(([a], [b]) => a - b)
		.map(([, members]) => members.sort(compareCodeUnits));
}

/** A complete undirected clique over `size` notes named `prefix0.md`, `prefix1.md`, ... */
function clique(prefix: string, size: number): TypedEdge[] {
	const edges: TypedEdge[] = [];
	for (let i = 0; i < size; i++) {
		for (let j = i + 1; j < size; j++) {
			edges.push(edge(`${prefix}${i}.md`, `${prefix}${j}.md`));
		}
	}
	return edges;
}

/** A ring of `size` notes, each linked to the next (and the last back to the first). */
function ring(size: number): TypedEdge[] {
	return Array.from({ length: size }, (_, i) => edge(`n${i}.md`, `n${(i + 1) % size}.md`));
}

describe('detectCommunities', () => {
	it('yields two communities for two cliques joined by one edge', () => {
		const labels = communitiesOf([...clique('a', 3), ...clique('b', 3), edge('a2.md', 'b0.md')]);
		// The single bridge is never enough to merge the cliques.
		expect(new Set(labels.values()).size).toBe(2);
		expect(groupsOf(labels)).toEqual([
			['a0.md', 'a1.md', 'a2.md'],
			['b0.md', 'b1.md', 'b2.md'],
		]);
	});

	it('makes an isolated note its own community', () => {
		const labels = communitiesOf([edge('a.md', 'b.md')], ['c.md']);
		expect(groupsOf(labels)).toEqual([['a.md', 'b.md'], ['c.md']]);
	});

	it('assigns indices by smallest member path, not discovery order', () => {
		// m joins z's community while n stays alone: sorting representatives would put
		// n before z, but the canonical order is by smallest member (m, then n).
		const labels = communitiesOf([edge('m.md', 'z.md')], ['n.md']);
		expect(groupsOf(labels)).toEqual([['m.md', 'z.md'], ['n.md']]);
		expect(labels.get('m.md')).toBe(0);
		expect(labels.get('z.md')).toBe(0);
		expect(labels.get('n.md')).toBe(1);
	});

	it('is identical under shuffled edge insertion order', () => {
		const edges = [...clique('a', 4), ...clique('b', 4), edge('a3.md', 'b0.md'), ...clique('c', 3)];
		const forward = communitiesOf(edges);
		const rotated = [...edges.slice(5), ...edges.slice(0, 5)];
		expect(communitiesOf([...edges].reverse())).toStrictEqual(forward);
		expect(communitiesOf(rotated)).toStrictEqual(forward);
	});

	it('covers every note once with a contiguous 0..k-1 range', () => {
		const labels = communitiesOf([...clique('a', 3), edge('x.md', 'y.md')], ['solo.md']);
		expect(labels.size).toBe(6);
		expect([...new Set(labels.values())].sort((a, b) => a - b)).toEqual([0, 1, 2]);
	});

	it('returns an empty map for an empty graph', () => {
		expect(communitiesOf([])).toStrictEqual(new Map());
	});

	it('converges on a 10k-node ring within the pass cap', () => {
		const labels = communitiesOf(ring(10_000));
		expect(labels.size).toBe(10_000);
		const distinct = new Set(labels.values());
		// Moves happened (a ring of singletons would keep 10k labels)...
		expect(distinct.size).toBeLessThan(10_000);
		// ...and the surviving labels are contiguous from zero.
		expect([...distinct].sort((a, b) => a - b)).toEqual(
			Array.from({ length: distinct.size }, (_, i) => i),
		);
		// Insertion order cannot matter at scale either.
		expect(communitiesOf([...ring(10_000)].reverse())).toStrictEqual(labels);
	});
});

/**
 * One weighted undirected graph in the shape local moving consumes: sorted
 * adjacency, degrees counting self-loops twice, and total weight = degree sum.
 */
function weightedGraph(
	nodes: readonly string[],
	edges: readonly (readonly [string, string, number])[],
	selfLoops: ReadonlyMap<string, number> = new Map(),
): WeightedGraph {
	const adjacency = new Map<string, { target: string; weight: number }[]>(
		nodes.map((node) => [node, []]),
	);
	for (const [a, b, weight] of edges) {
		adjacency.get(a)?.push({ target: b, weight });
		adjacency.get(b)?.push({ target: a, weight });
	}
	const degree = new Map<string, number>();
	const selfLoop = new Map<string, number>();
	for (const node of nodes) {
		const neighbors = [...(adjacency.get(node) ?? [])].sort((x, y) =>
			compareCodeUnits(x.target, y.target),
		);
		adjacency.set(node, neighbors);
		const own = selfLoops.get(node) ?? 0;
		selfLoop.set(node, own);
		degree.set(
			node,
			neighbors.reduce((sum, entry) => sum + entry.weight, 0) + 2 * own,
		);
	}
	const totalWeight = [...degree.values()].reduce((sum, value) => sum + value, 0);
	return { adjacency, degree, selfLoop, totalWeight };
}

/** Level 0 as the implementation builds it: the unweighted projection, weight 1 per edge. */
function levelZeroOf(view: GraphView): WeightedGraph {
	const projection = projectUndirected(view);
	const adjacency = new Map<string, readonly { target: string; weight: number }[]>();
	for (const [note, neighbors] of projection.adjacency) {
		adjacency.set(
			note,
			neighbors.map((target) => ({ target, weight: 1 })),
		);
	}
	const selfLoop = new Map<string, number>();
	for (const note of adjacency.keys()) selfLoop.set(note, 0);
	return {
		adjacency,
		degree: projection.degree,
		selfLoop,
		totalWeight: 2 * projection.edgeCount,
	};
}

describe('localMoving on weighted graphs', () => {
	it('keeps two triangles apart when their internal weight dwarfs the bridge', () => {
		// Weight 5 is not a power of two: a float gain implementation would drift.
		const graph = weightedGraph(
			['a0.md', 'a1.md', 'a2.md', 'b0.md', 'b1.md', 'b2.md'],
			[
				['a0.md', 'a1.md', 5],
				['a1.md', 'a2.md', 5],
				['a0.md', 'a2.md', 5],
				['b0.md', 'b1.md', 5],
				['b1.md', 'b2.md', 5],
				['b0.md', 'b2.md', 5],
				['a2.md', 'b0.md', 1],
			],
		);
		const labels = localMoving(graph);
		expect(new Set(labels.values()).size).toBe(2);
		expect(labels.get('a0.md')).toBe(labels.get('a2.md'));
		expect(labels.get('b0.md')).toBe(labels.get('b2.md'));
		expect(labels.get('a0.md')).not.toBe(labels.get('b0.md'));
	});

	it('terminates in one sweep on a one-node graph with a self-loop', () => {
		const graph = weightedGraph(['solo.md'], [], new Map([['solo.md', 4]]));
		expect(localMoving(graph, { maxPasses: 1 })).toStrictEqual(
			new Map([['solo.md', 'solo.md']]),
		);
	});

	it('keeps a heavy self-loop node out of a strongly linked pair', () => {
		// The self-loop inflates hub's degree, so the 2m - Sigma*k penalty of joining
		// the pair outweighs the one light link: a heavy self-loop is hard to pull out.
		const graph = weightedGraph(
			['hub.md', 'c0.md', 'c1.md'],
			[
				['c0.md', 'c1.md', 100],
				['hub.md', 'c0.md', 1],
			],
			new Map([['hub.md', 100]]),
		);
		const labels = localMoving(graph);
		expect(labels.get('hub.md')).not.toBe(labels.get('c0.md'));
	});

	it('is order-independent on non-power-of-two weights', () => {
		const edges = [
			['x.md', 'y.md', 3],
			['y.md', 'z.md', 7],
			['x.md', 'z.md', 3],
			['z.md', 'w.md', 5],
		] as const;
		const forward = localMoving(weightedGraph(['x.md', 'y.md', 'z.md', 'w.md'], edges));
		const reversed = localMoving(
			weightedGraph(['x.md', 'y.md', 'z.md', 'w.md'], [...edges].reverse()),
		);
		expect(reversed).toStrictEqual(forward);
	});
});

describe('modularity and aggregation', () => {
	const triangle = (prefix: string): readonly (readonly [string, string, number])[] => [
		[`${prefix}0.md`, `${prefix}1.md`, 5],
		[`${prefix}1.md`, `${prefix}2.md`, 5],
		[`${prefix}0.md`, `${prefix}2.md`, 5],
	];
	/** A ring of cliques: each group is a clique, consecutive groups joined by one bridge. */
	function ringOfCliques(groups: number, size: number): TypedEdge[] {
		const edges: TypedEdge[] = [];
		for (let group = 0; group < groups; group++) {
			edges.push(...clique(`g${group}_`, size));
			edges.push(edge(`g${group}_0.md`, `g${(group + 1) % groups}_0.md`));
		}
		return edges;
	}
	const bridgedTriangles = weightedGraph(
		['a0.md', 'a1.md', 'a2.md', 'b0.md', 'b1.md', 'b2.md'],
		[...triangle('a'), ...triangle('b'), ['a2.md', 'b0.md', 1]],
	);

	it('scores a two-clique partition above the all-singletons partition', () => {
		const singletons = new Map([...bridgedTriangles.adjacency.keys()].map((node) => [node, node]));
		const twoCliques = new Map(
			[...bridgedTriangles.adjacency.keys()].map((node) => [node, node.startsWith('a') ? 'a0.md' : 'b0.md']),
		);
		expect(modularityOf(bridgedTriangles, twoCliques)).toBeGreaterThan(
			modularityOf(bridgedTriangles, singletons),
		);
	});

	it('aggregates a partition into super-nodes whose id is the smallest member path', () => {
		const partition = new Map(
			[...bridgedTriangles.adjacency.keys()].map((node) => [node, node.startsWith('a') ? 'a0.md' : 'b0.md']),
		);
		const { graph: aggregated, members } = aggregateLevel(bridgedTriangles, partition);

		expect([...members.keys()].sort(compareCodeUnits)).toEqual(['a0.md', 'b0.md']);
		expect(members.get('a0.md')).toEqual(['a0.md', 'a1.md', 'a2.md']);
		expect(members.get('b0.md')).toEqual(['b0.md', 'b1.md', 'b2.md']);
		// Three internal edges of weight 5, member degrees 10 + 10 + 11, and the bridge.
		expect(aggregated.selfLoop.get('a0.md')).toBe(15);
		expect(aggregated.degree.get('a0.md')).toBe(31);
		expect(aggregated.totalWeight).toBe(62);
		expect(aggregated.adjacency.get('a0.md')).toEqual([{ target: 'b0.md', weight: 1 }]);
	});

	it('accepts an aggregation level only when it improves modularity', () => {
		// A ring of cliques: level 0 can only resolve each clique, while aggregation
		// exposes the ring of super-nodes and strictly improves the partition.
		const view = viewOf(ringOfCliques(12, 3));
		const level0 = levelZeroOf(view);
		const level0Labels = localMoving(level0);
		const finalLabels = new Map([...detectCommunities(view)].map(([note, label]) => [note, `c${label}`]));
		expect(modularityOf(level0, finalLabels)).toBeGreaterThan(modularityOf(level0, level0Labels));
	});

	it('exposes a bounded level cap and converges inside it', () => {
		expect(Number.isInteger(MAX_LOUVAIN_LEVELS)).toBe(true);
		expect(MAX_LOUVAIN_LEVELS).toBeGreaterThanOrEqual(2);
		const labels = communitiesOf(ring(1000));
		const distinct = [...new Set(labels.values())].sort((a, b) => a - b);
		expect(labels.size).toBe(1000);
		expect(distinct).toEqual(Array.from({ length: distinct.length }, (_, index) => index));
	});
});

describe('canonicalizeLabels', () => {
	it('relabels groups by smallest member path into a contiguous range', () => {
		const canonical = canonicalizeLabels(
			new Map([
				['z.md', 'rep-z'],
				['b.md', 'rep-b'],
				['a.md', 'rep-z'],
				['c.md', 'rep-b'],
			]),
		);
		expect(canonical).toStrictEqual(
			new Map([
				['a.md', 0],
				['z.md', 0],
				['b.md', 1],
				['c.md', 1],
			]),
		);
	});

	it('returns an empty map for an empty partition', () => {
		expect(canonicalizeLabels(new Map())).toStrictEqual(new Map());
	});
});
