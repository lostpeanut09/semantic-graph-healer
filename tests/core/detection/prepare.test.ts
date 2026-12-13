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
