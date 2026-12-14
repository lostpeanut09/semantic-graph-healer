import { describe, expect, it } from 'vitest';
import { buildDirectedCsr, buildUndirectedCsr } from '../../../src/core/analysis/csr';
import type { UndirectedProjection } from '../../../src/core/analysis/projection';
import { createGraphView, type GraphView } from '../../../src/core/detection/graphView';
import { compareCodeUnits } from '../../../src/core/detection/id';
import type { TypedEdge } from '../../../src/model/graph';
import { applyDelta, createAnalysisState, type AnalysisState } from '../../../src/workers/analysisCore';

/**
 * csr.test.ts - the directed CSR projection: offsets/targets over sorted notes,
 * a path index, and identical arrays however the edges were inserted.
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

describe('buildDirectedCsr', () => {
	it('projects a four-note graph into non-decreasing offsets ending at the edge count', () => {
		const csr = buildDirectedCsr(
			viewOf([edge('a.md', 'b.md'), edge('a.md', 'c.md'), edge('b.md', 'd.md')]),
		);
		expect(csr.paths.length).toBe(4);
		expect(csr.paths).toEqual(['a.md', 'b.md', 'c.md', 'd.md']);
		expect(csr.paths).toEqual([...csr.paths].sort(compareCodeUnits));
		expect(csr.offsets.length).toBe(csr.paths.length + 1);
		expect(Array.from(csr.offsets)).toEqual([0, 2, 3, 3, 3]);
		expect(Array.from(csr.targets)).toEqual([1, 2, 3]);
		expect(Array.from(csr.outDegree)).toEqual([2, 1, 0, 0]);
		expect(csr.offsets[csr.offsets.length - 1]).toBe(csr.targets.length);
		for (let i = 1; i < csr.offsets.length; i++) {
			const current = csr.offsets[i]!;
			const previous = csr.offsets[i - 1]!;
			expect(current).toBeGreaterThanOrEqual(previous);
		}
	});

	it('maps every path to its position in the sorted path list', () => {
		const csr = buildDirectedCsr(viewOf([edge('z.md', 'a.md'), edge('m.md', 'z.md')]));
		expect(csr.index.size).toBe(csr.paths.length);
		for (const [path, position] of csr.index) {
			expect(csr.paths[position]).toBe(path);
		}
	});

	it("keeps the view's sorted neighbor order inside each source", () => {
		// Insertion order z, a, m must not leak into the target slice.
		const csr = buildDirectedCsr(
			viewOf([edge('hub.md', 'z.md'), edge('hub.md', 'a.md'), edge('hub.md', 'm.md')]),
		);
		const hub = csr.index.get('hub.md')!;
		const slice = Array.from(csr.targets.subarray(csr.offsets[hub], csr.offsets[hub + 1]));
		expect(slice.map((position) => csr.paths[position])).toEqual(['a.md', 'm.md', 'z.md']);
	});

	it('returns an empty projection for an empty graph', () => {
		const csr = buildDirectedCsr(viewOf([]));
		expect(csr.paths).toEqual([]);
		expect(Array.from(csr.offsets)).toEqual([0]);
		expect(csr.targets.length).toBe(0);
		expect(csr.outDegree.length).toBe(0);
		expect(csr.index.size).toBe(0);
	});

	it('returns identical arrays for the same graph built in reversed insertion order', () => {
		const edges = [
			edge('a.md', 'b.md'),
			edge('b.md', 'c.md'),
			edge('c.md', 'a.md'),
			edge('a.md', 'c.md'),
		];
		const forward = buildDirectedCsr(viewOf(edges));
		const backward = buildDirectedCsr(viewOf([...edges].reverse()));
		expect(forward.paths).toEqual(backward.paths);
		expect(Array.from(forward.offsets)).toEqual(Array.from(backward.offsets));
		expect(Array.from(forward.targets)).toEqual(Array.from(backward.targets));
		expect(Array.from(forward.outDegree)).toEqual(Array.from(backward.outDegree));
	});
});

describe('buildUndirectedCsr', () => {
	it('never fabricates an edge to node 0 for an out-of-view projection neighbour', () => {
		const graph = viewOf([edge('a.md', 'b.md')]);
		// A caller-supplied projection is an arbitrary input: its degree says two
		// neighbours for a.md but one of them is not a note of this view.
		const projection: UndirectedProjection = {
			adjacency: new Map([
				['a.md', ['b.md', 'ghost.md']],
				['b.md', ['a.md']],
			]),
			degree: new Map([
				['a.md', 2],
				['b.md', 1],
			]),
			edgeCount: 1,
		};
		const csr = buildUndirectedCsr(graph, projection);
		const a = csr.index.get('a.md')!;
		const slice = Array.from(csr.targets.subarray(csr.offsets[a], csr.offsets[a + 1]));
		expect(slice).toEqual([csr.index.get('b.md')]);
		expect(csr.outDegree[a]).toBe(1);
	});
});
