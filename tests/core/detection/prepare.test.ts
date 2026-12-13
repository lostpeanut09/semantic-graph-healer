import { describe, expect, it } from 'vitest';
import { prepareDerived, type DerivedIndexes } from '../../../src/core/detection/prepare';
import { createGraphView } from '../../../src/core/detection/graphView';
import type { TypedEdge } from '../../../src/model/graph';
import { applyDelta, createAnalysisState, type AnalysisState } from '../../../src/workers/analysisCore';

/**
 * prepare.test.ts - the shared derived topology indexes: undirected connected
 * components (largest first) and, per articulation point, the size of the
 * largest component its removal separates.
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

/** Indexes entries into a fresh AnalysisState, registering every endpoint as a note. */
function stateWith(entries: readonly (readonly [string, readonly TypedEdge[]])[]): AnalysisState {
	const bySource = new Map<string, TypedEdge[]>();
	const register = (path: string): void => {
		if (!bySource.has(path)) bySource.set(path, []);
	};
	for (const [path, edges] of entries) {
		register(path);
		for (const record of edges) {
			register(record.source);
			if (record.target !== null) register(record.target);
			bySource.get(record.source)?.push(record);
		}
	}
	const state = createAnalysisState();
	applyDelta(state, {
		upserts: [...bySource].map(([path, list]) => ({ path, edges: list })),
		deletes: [],
	});
	return state;
}

/** The prepared indexes over a raw entry list. */
function prepare(entries: readonly (readonly [string, readonly TypedEdge[]])[]): DerivedIndexes {
	return prepareDerived(createGraphView(stateWith(entries)));
}

/** The prepared indexes over a plain edge list, bucketed by source. */
function prepareEdges(edges: readonly TypedEdge[]): DerivedIndexes {
	const bySource = new Map<string, TypedEdge[]>();
	for (const record of edges) {
		const bucket = bySource.get(record.source) ?? [];
		bucket.push(record);
		bySource.set(record.source, bucket);
	}
	return prepare([...bySource]);
}

describe('connected components (DET-14)', () => {
	it('lists disconnected clusters largest first with members sorted', () => {
		const { components } = prepare([
			['c.md', [edge('c.md', 'b.md')]],
			['b.md', [edge('b.md', 'a.md')]],
			['e.md', [edge('e.md', 'd.md')]],
		]);
		expect(components).toEqual([
			['a.md', 'b.md', 'c.md'],
			['d.md', 'e.md'],
		]);
	});

	it('sorts equal-size components by their first member', () => {
		const { components } = prepare([
			['y.md', [edge('y.md', 'z.md')]],
			['a.md', [edge('a.md', 'b.md')]],
		]);
		expect(components).toEqual([
			['a.md', 'b.md'],
			['y.md', 'z.md'],
		]);
	});

	it('keeps an isolated note as a size-one component', () => {
		const { components, articulation } = prepare([['isolated.md', []]]);
		expect(components).toEqual([['isolated.md']]);
		expect(articulation.size).toBe(0);
	});
});

describe('articulation points (DET-11)', () => {
	it('reports a chain middle as the only articulation point', () => {
		const { articulation } = prepareEdges([edge('a.md', 'b.md'), edge('b.md', 'c.md')]);
		expect(articulation.size).toBe(1);
		expect(articulation.get('b.md')).toBe(1);
	});

	it('reports a star center once with a separated size of one', () => {
		const leaves = ['l1.md', 'l2.md', 'l3.md', 'l4.md'];
		const { articulation } = prepareEdges(leaves.map((leaf) => edge('center.md', leaf)));
		expect(Object.fromEntries(articulation)).toEqual({ 'center.md': 1 });
	});

	it('reports no articulation point in a cycle', () => {
		const { articulation } = prepareEdges([
			edge('a.md', 'b.md'),
			edge('b.md', 'c.md'),
			edge('c.md', 'a.md'),
		]);
		expect(articulation.size).toBe(0);
	});

	it('reports the bridging note with the far cluster size', () => {
		// Two 2-note clusters joined through m: removing m splits 2 and 2,
		// while b and c each get the 3-note side from the V - subtree rule.
		const { articulation } = prepareEdges([
			edge('a.md', 'b.md'),
			edge('b.md', 'm.md'),
			edge('m.md', 'c.md'),
			edge('c.md', 'd.md'),
		]);
		expect(Object.fromEntries(articulation)).toEqual({ 'b.md': 3, 'c.md': 3, 'm.md': 2 });
	});

	it('reports no articulation point for a two-node graph', () => {
		const { articulation } = prepareEdges([edge('a.md', 'b.md')]);
		expect(articulation.size).toBe(0);
	});

	it('counts a child subtree that reconnects to the parent side (CR-01)', () => {
		// Removing n05 leaves {n03} (1) and {n00,n01,n02,n04,n06} (5): n06's subtree
		// reconnects to the parent side through n00-n06, so it belongs to the 5.
		const pairs: [string, string][] = [
			['n00.md', 'n01.md'],
			['n00.md', 'n06.md'],
			['n01.md', 'n02.md'],
			['n01.md', 'n04.md'],
			['n02.md', 'n05.md'],
			['n03.md', 'n05.md'],
			['n04.md', 'n06.md'],
			['n05.md', 'n06.md'],
		];
		const { articulation } = prepare(pairs.map(([from, to]) => [from, [edge(from, to)]]));
		expect(articulation.get('n05.md')).toBe(5);
	});

	it('matches a brute-force removal reference on random graphs', () => {
		// Same check the review used: remove each node and take the largest piece of
		// its component. Deterministic LCG so a failure is reproducible.
		let seed = 42;
		const random = (): number => {
			seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
			return seed / 2_147_483_648;
		};
		const componentsOf = (
			paths: readonly string[],
			adjacency: ReadonlyMap<string, string[]>,
			excluded: string | null,
		): string[][] => {
			const seen = new Set<string>(excluded === null ? [] : [excluded]);
			const components: string[][] = [];
			for (const start of paths) {
				if (seen.has(start)) continue;
				const members: string[] = [];
				const pending = [start];
				seen.add(start);
				while (pending.length > 0) {
					const node = pending.pop()!;
					members.push(node);
					for (const next of adjacency.get(node) ?? []) {
						if (seen.has(next)) continue;
						seen.add(next);
						pending.push(next);
					}
				}
				components.push(members);
			}
			return components;
		};
		const bruteForce = (paths: readonly string[], adjacency: ReadonlyMap<string, string[]>) => {
			const componentOf = new Map<string, number>();
			componentsOf(paths, adjacency, null).forEach((members, position) => {
				for (const member of members) componentOf.set(member, position);
			});
			const result: Record<string, number> = {};
			for (const removed of paths) {
				const home = componentOf.get(removed);
				// Only the removed node's own component can split: count its pieces after.
				const pieces = componentsOf(paths, adjacency, removed).filter((members) =>
					members.some((member) => componentOf.get(member) === home),
				);
				if (pieces.length > 1) {
					result[removed] = Math.max(...pieces.map((members) => members.length));
				}
			}
			return result;
		};
		for (let trial = 0; trial < 40; trial += 1) {
			const paths = Array.from({ length: 8 }, (_, position) => `n${position}.md`);
			const adjacency = new Map<string, string[]>(paths.map((path) => [path, []]));
			const bySource = new Map<string, TypedEdge[]>(paths.map((path) => [path, []]));
			for (let a = 0; a < paths.length; a += 1) {
				for (let b = a + 1; b < paths.length; b += 1) {
					if (random() >= 0.3) continue;
					const from = paths[a]!;
					const to = paths[b]!;
					adjacency.get(from)?.push(to);
					adjacency.get(to)?.push(from);
					bySource.get(from)?.push(edge(from, to));
				}
			}
			const { articulation } = prepare([...bySource]);
			expect(Object.fromEntries(articulation)).toEqual(bruteForce(paths, adjacency));
		}
	});
});

describe('prepared topology integration', () => {
	it('exposes SCCs, components and articulation together on the prepared indexes', () => {
		const derived = prepare([
			['a.md', [edge('a.md', 'b.md')]],
			['b.md', [edge('b.md', 'a.md'), edge('b.md', 'c.md')]],
			['c.md', [edge('c.md', 'd.md')]],
			['d.md', [edge('d.md', 'c.md')]],
			['e.md', []],
		]);
		expect(derived.stronglyConnected).toEqual([
			['a.md', 'b.md'],
			['c.md', 'd.md'],
		]);
		expect(derived.components).toEqual([
			['a.md', 'b.md', 'c.md', 'd.md'],
			['e.md'],
		]);
		expect(Object.fromEntries(derived.articulation)).toEqual({ 'b.md': 2, 'c.md': 2 });
	});

	it('handles a 20 000-node ring iteratively', () => {
		const length = 20_000;
		const entries: (readonly [string, readonly TypedEdge[]])[] = [];
		for (let i = 0; i < length; i++) {
			const path = `ring${String(i).padStart(6, '0')}.md`;
			const next = `ring${String((i + 1) % length).padStart(6, '0')}.md`;
			entries.push([path, [edge(path, next)]]);
		}
		const derived = prepare(entries);
		expect(derived.components).toHaveLength(1);
		expect(derived.components[0]).toHaveLength(length);
		expect(derived.articulation.size).toBe(0);
	});
});
