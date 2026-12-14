import { describe, expect, it } from 'vitest';
import { buildUndirectedCsr, type Csr } from '../../../src/core/analysis/csr';
import { clusteringCoefficients, triangleCounts } from '../../../src/core/analysis/triangles';
import { createGraphView, type GraphView } from '../../../src/core/detection/graphView';
import type { TypedEdge } from '../../../src/model/graph';
import { applyDelta, createAnalysisState, type AnalysisState } from '../../../src/workers/analysisCore';

/**
 * triangles.test.ts - degree-oriented triangle counting and the local/global
 * clustering coefficients: exact on known-answer graphs, finite on the empty
 * one, and identical however the edges were inserted.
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

/** The undirected CSR a kernel reads. */
function undirectedOf(edges: readonly TypedEdge[], isolated: readonly string[] = []): Csr {
	return buildUndirectedCsr(viewOf(edges, isolated));
}

/** The triangle edge set: a-b, b-c, c-a. */
function triangleEdges(): TypedEdge[] {
	return [edge('a.md', 'b.md'), edge('b.md', 'c.md'), edge('c.md', 'a.md')];
}

/** The path edge set: a-b, b-c. */
function pathEdges(): TypedEdge[] {
	return [edge('a.md', 'b.md'), edge('b.md', 'c.md')];
}

/** The square a-b-c-d with the a-c diagonal: two triangles over eight triples. */
function squareWithDiagonalEdges(): TypedEdge[] {
	return [
		edge('a.md', 'b.md'),
		edge('b.md', 'c.md'),
		edge('c.md', 'd.md'),
		edge('d.md', 'a.md'),
		edge('a.md', 'c.md'),
	];
}

describe('triangleCounts', () => {
	it('counts one triangle on K3 with every node in it once', () => {
		const stats = triangleCounts(undirectedOf(triangleEdges()));
		expect(stats.total).toBe(1);
		expect(Array.from(stats.perNode)).toEqual([1, 1, 1]);
		expect(stats.triples).toBe(3);
	});

	it('counts no triangle on a path but keeps its one connected triple', () => {
		const stats = triangleCounts(undirectedOf(pathEdges()));
		expect(stats.total).toBe(0);
		expect(Array.from(stats.perNode)).toEqual([0, 0, 0]);
		expect(stats.triples).toBe(1);
	});

	it('counts both triangles of a square with one diagonal', () => {
		const stats = triangleCounts(undirectedOf(squareWithDiagonalEdges()));
		expect(stats.total).toBe(2);
		expect(stats.triples).toBe(8);
	});

	it('breaks degree ties on path order so insertion order never changes the counts', () => {
		const edges = [...triangleEdges(), edge('a.md', 'c.md')];
		const forward = triangleCounts(undirectedOf(edges));
		const backward = triangleCounts(undirectedOf([...edges].reverse()));
		expect(Array.from(forward.perNode)).toEqual(Array.from(backward.perNode));
		expect(forward.total).toBe(backward.total);
		expect(forward.triples).toBe(backward.triples);
	});

	it('is empty and zero on the empty graph', () => {
		const stats = triangleCounts(undirectedOf([]));
		expect(stats.total).toBe(0);
		expect(stats.triples).toBe(0);
		expect(stats.perNode.length).toBe(0);
	});
});

describe('clusteringCoefficients', () => {
	it('reports local 1 everywhere and global 1 on K3', () => {
		const csr = undirectedOf(triangleEdges());
		const coefficients = clusteringCoefficients(csr, triangleCounts(csr));
		expect(Array.from(coefficients.local)).toEqual([1, 1, 1]);
		expect(coefficients.globalCoefficient).toBe(1);
	});

	it('reports every local coefficient 0 and global 0 on a path', () => {
		const csr = undirectedOf(pathEdges());
		const coefficients = clusteringCoefficients(csr, triangleCounts(csr));
		expect(Array.from(coefficients.local)).toEqual([0, 0, 0]);
		expect(coefficients.globalCoefficient).toBe(0);
	});

	it('reports exactly 0.75 global on the square with one diagonal', () => {
		const csr = undirectedOf(squareWithDiagonalEdges());
		const coefficients = clusteringCoefficients(csr, triangleCounts(csr));
		// 3 * 2 triangles / 8 triples
		expect(coefficients.globalCoefficient).toBe(0.75);
		for (const value of coefficients.local) expect(Number.isFinite(value)).toBe(true);
	});

	it('reports local 0 for an isolated vertex and counts no triples through it', () => {
		const csr = undirectedOf([edge('a.md', 'b.md')], ['lonely.md']);
		const stats = triangleCounts(csr);
		const coefficients = clusteringCoefficients(csr, stats);
		const position = csr.index.get('lonely.md');
		expect(position).toBeDefined();
		expect(coefficients.local[position!]).toBe(0);
		expect(stats.triples).toBe(0);
	});

	it('returns finite zeros on the empty graph instead of NaN', () => {
		const csr = undirectedOf([]);
		const coefficients = clusteringCoefficients(csr, triangleCounts(csr));
		expect(coefficients.globalCoefficient).toBe(0);
		expect(Number.isFinite(coefficients.globalCoefficient)).toBe(true);
		expect(coefficients.local.length).toBe(0);
	});
});
