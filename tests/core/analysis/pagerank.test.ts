import { describe, expect, it } from 'vitest';
import { DEFAULT_ANALYSIS_CONSTANTS } from '../../../src/core/analysis/constants';
import { buildDirectedCsr } from '../../../src/core/analysis/csr';
import { degreeCentrality, pageRank, topAuthorities } from '../../../src/core/analysis/pagerank';
import { createGraphView, type GraphView } from '../../../src/core/detection/graphView';
import type { TypedEdge } from '../../../src/model/graph';
import { applyDelta, createAnalysisState, type AnalysisState } from '../../../src/workers/analysisCore';

/**
 * pagerank.test.ts - the ranking kernels: normalized dangling-safe power
 * iteration, the deterministic top-5% authority cut, and the degree fallback.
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

/** Total of a rank vector; every real vector must sum to one. */
function sumOf(values: Float64Array): number {
	let total = 0;
	for (const value of values) total += value;
	return total;
}

/** The complete directed graph over `n` notes: every ordered pair of distinct notes. */
function completeGraph(size: number): TypedEdge[] {
	const edges: TypedEdge[] = [];
	for (let i = 0; i < size; i++) {
		for (let j = 0; j < size; j++) {
			if (i !== j) edges.push(edge(`n${i}.md`, `n${j}.md`));
		}
	}
	return edges;
}

describe('pageRank', () => {
	it('splits the mass evenly on a two-node cycle and sums to 1', () => {
		const rank = pageRank(buildDirectedCsr(viewOf([edge('a.md', 'b.md'), edge('b.md', 'a.md')])));
		expect(rank.length).toBe(2);
		expect(Math.abs(rank[0]! - rank[1]!)).toBeLessThan(1e-9);
		expect(Math.abs(sumOf(rank) - 1)).toBeLessThan(1e-6);
	});

	it('ranks the center of a star strictly above every leaf and sums to 1', () => {
		const csr = buildDirectedCsr(
			viewOf([edge('l1.md', 'c.md'), edge('l2.md', 'c.md'), edge('l3.md', 'c.md')]),
		);
		const rank = pageRank(csr);
		const center = csr.index.get('c.md')!;
		for (const leaf of ['l1.md', 'l2.md', 'l3.md']) {
			expect(rank[center]!).toBeGreaterThan(rank[csr.index.get(leaf)!]!);
		}
		expect(Math.abs(sumOf(rank) - 1)).toBeLessThan(1e-6);
	});

	it('redistributes dangling mass so the vector still sums to 1', () => {
		// b has out-degree 0: its whole rank must flow back, not vanish.
		const rank = pageRank(buildDirectedCsr(viewOf([edge('a.md', 'b.md')])));
		expect(Math.abs(sumOf(rank) - 1)).toBeLessThan(1e-6);
		expect(rank[0]!).toBeGreaterThan(0);
		expect(rank[1]!).toBeGreaterThan(0);
	});

	it('returns an empty vector for an empty graph', () => {
		expect(pageRank(buildDirectedCsr(viewOf([]))).length).toBe(0);
	});

	it('honors an injected damping and iteration cap without losing normalization', () => {
		const constants = {
			...DEFAULT_ANALYSIS_CONSTANTS,
			pageRank: { ...DEFAULT_ANALYSIS_CONSTANTS.pageRank, maxIterations: 2 },
		};
		const rank = pageRank(buildDirectedCsr(viewOf([edge('a.md', 'b.md'), edge('b.md', 'a.md')])), constants);
		expect(Math.abs(sumOf(rank) - 1)).toBeLessThan(1e-6);
	});

	it('returns identical rank vectors for the same graph in reversed insertion order', () => {
		const edges = [edge('a.md', 'b.md'), edge('b.md', 'c.md'), edge('c.md', 'a.md')];
		const forward = pageRank(buildDirectedCsr(viewOf(edges)));
		const backward = pageRank(buildDirectedCsr(viewOf([...edges].reverse())));
		expect(Array.from(forward)).toEqual(Array.from(backward));
	});
});

describe('topAuthorities', () => {
	it('keeps max(1, ceil(share * n)) records ordered by rank desc then path asc', () => {
		const csr = buildDirectedCsr(
			viewOf([edge('a.md', 'b.md'), edge('b.md', 'c.md'), edge('c.md', 'd.md')]),
		);
		// A hand-made rank vector with a deliberate tie between b and c.
		const rank = new Float64Array([0.4, 0.3, 0.3, 0]);
		const authorities = topAuthorities(csr, rank, 0.5);
		expect(authorities.map((record) => record.path)).toEqual(['a.md', 'b.md']);
		expect(authorities.map((record) => record.rank)).toEqual([1, 2]);
		expect(authorities[0]!.score).toBe(0.4);
	});

	it('returns at least one record when the share rounds to zero', () => {
		const csr = buildDirectedCsr(
			viewOf([edge('a.md', 'b.md'), edge('b.md', 'c.md'), edge('c.md', 'd.md')]),
		);
		// ceil(0.05 * 4) = 1: the smallest cut is still one authority.
		expect(topAuthorities(csr, new Float64Array([0.1, 0.2, 0.3, 0.4]), 0.05)).toHaveLength(1);
	});

	it('returns nothing for an empty graph', () => {
		expect(topAuthorities(buildDirectedCsr(viewOf([])), new Float64Array(0), 0.05)).toEqual([]);
	});

	it('rounds at the injected precision, not the module default', () => {
		const csr = buildDirectedCsr(viewOf([edge('a.md', 'b.md'), edge('b.md', 'c.md')]));
		const rank = new Float64Array([0.123456, 0.5, 0.25]);
		// Every note is in the cut at share 1, so the fractional score is visible.
		const atDefault = topAuthorities(csr, rank, 1);
		const atFive = topAuthorities(csr, rank, 1, 5);
		expect(atDefault.find((record) => record.path === 'a.md')!.score).toBe(0.123);
		expect(atFive.find((record) => record.path === 'a.md')!.score).toBe(0.12346);
	});
});

describe('degreeCentrality', () => {
	it('returns the undirected degree over n - 1 on a complete three-node graph', () => {
		const csr = buildDirectedCsr(viewOf(completeGraph(3)));
		// Every node: (2 in + 2 out) / 2 over n - 1 = 1 - a reciprocal pair is one edge.
		expect(Array.from(degreeCentrality(csr))).toEqual([1, 1, 1]);
	});

	it('returns zeros when there is at most one note', () => {
		expect(Array.from(degreeCentrality(buildDirectedCsr(viewOf([], ['solo.md']))))).toEqual([0]);
		expect(degreeCentrality(buildDirectedCsr(viewOf([]))).length).toBe(0);
	});

	it('shares the top-5% authority cut with the power iteration', () => {
		const csr = buildDirectedCsr(viewOf(completeGraph(3)));
		const authorities = topAuthorities(csr, degreeCentrality(csr), 0.05);
		// All three degrees tie at 2, so the cut keeps one and the path breaks the tie.
		expect(authorities).toHaveLength(1);
		expect(authorities[0]!.path).toBe('n0.md');
	});
});
