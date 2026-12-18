import { describe, expect, it } from 'vitest';
import {
	brandesBetweenness,
	createBrandesScratch,
	harmonicCloseness,
	selectPivots,
	shortestPathStats,
} from '../../../src/core/analysis/betweenness';
import { buildUndirectedCsr, type Csr } from '../../../src/core/analysis/csr';
import { createGraphView } from '../../../src/core/detection/graphView';
import type { TypedEdge } from '../../../src/model/graph';
import { applyDelta, createAnalysisState } from '../../../src/workers/analysisCore';

/**
 * betweenness.test.ts - the exact centrality kernels on hand-built graphs:
 * Brandes normalization pinned on a star and a path, harmonic closeness that
 * survives disconnected components, and one BFS per pivot filling distances,
 * path counts and dependencies together.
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

/** The undirected CSR over edges indexed into a fresh AnalysisState. */
function csrOf(edges: readonly TypedEdge[]): Csr {
	const bySource = new Map<string, TypedEdge[]>();
	const register = (path: string): void => {
		if (!bySource.has(path)) bySource.set(path, []);
	};
	for (const record of edges) {
		register(record.source);
		if (record.target !== null) register(record.target);
		bySource.get(record.source)?.push(record);
	}
	const state = createAnalysisState();
	applyDelta(state, {
		upserts: [...bySource].map(([path, list]) => ({ path, edges: list })),
		deletes: [],
	});
	return buildUndirectedCsr(createGraphView(state));
}

/** Every vertex as a pivot, in ascending order - the exact configuration. */
function allPivots(csr: Csr): Int32Array {
	return Int32Array.from({ length: csr.paths.length }, (_, position) => position);
}

/** A star over one centre and `leaves` leaves, all edges from the centre. */
function star(leaves: number): TypedEdge[] {
	return Array.from({ length: leaves }, (_, i) => edge('center.md', `l${i}.md`));
}

describe('brandesBetweenness', () => {
	it('normalizes a star so the centre is 1 and every leaf is 0', () => {
		const csr = csrOf(star(3));
		const values = brandesBetweenness(csr, allPivots(csr));
		expect(values[csr.index.get('center.md')!]).toBeCloseTo(1, 10);
		for (let i = 0; i < 3; i++) {
			expect(values[csr.index.get(`l${i}.md`)!]).toBeCloseTo(0, 10);
		}
	});

	it('ranks a path monotonically toward its middle with the closed form pinned', () => {
		const csr = csrOf([
			edge('p0.md', 'p1.md'),
			edge('p1.md', 'p2.md'),
			edge('p2.md', 'p3.md'),
			edge('p3.md', 'p4.md'),
		]);
		const values = brandesBetweenness(csr, allPivots(csr));
		expect(values[0]).toBe(0);
		expect(values[4]).toBe(0);
		expect(values[1]).toBeGreaterThan(values[0]!);
		expect(values[2]).toBeGreaterThan(values[1]!);
		expect(values[3]).toBeGreaterThan(values[4]!);
		// 4 unordered pairs route through the middle of a 5-path, over (n-1)(n-2)/2 = 6.
		expect(values[2]).toBeCloseTo(2 / 3, 10);
	});

	it('returns zeros for a graph with at most two notes', () => {
		const csr = csrOf([edge('a.md', 'b.md')]);
		expect(Array.from(brandesBetweenness(csr, allPivots(csr)))).toEqual([0, 0]);
	});

	it('stays finite when the shortest-path counts overflow Float64', () => {
		// Each diamond doubles the number of shortest paths from the first apex:
		// 1200 diamonds is 2^1200 paths, far beyond the Float64 range, so the raw
		// sigma would be Infinity and every ratio Infinity * 0 = NaN. A second
		// component keeps some vertices unreached from each pivot, which is where
		// a poisoned coefficient would otherwise leak NaN into their records.
		const diamonds = 1200;
		const edges: TypedEdge[] = [];
		for (let i = 0; i < diamonds; i++) {
			const top = `d${i}.md`;
			const left = `l${i}.md`;
			const right = `r${i}.md`;
			const bottom = `d${i + 1}.md`;
			edges.push(edge(top, left), edge(top, right), edge(left, bottom), edge(right, bottom));
		}
		edges.push(edge('x.md', 'y.md'));
		const csr = csrOf(edges);
		// 1200 diamonds add three notes each (apex, two middles) plus the final apex,
		// the second component and its two notes.
		expect(csr.paths.length).toBe(3 * diamonds + 3);
		const values = brandesBetweenness(csr, allPivots(csr));
		for (const value of values) {
			expect(Number.isFinite(value)).toBe(true);
			expect(value).toBeGreaterThanOrEqual(0);
		}
	});
});

describe('harmonicCloseness', () => {
	it('gives the star centre 1 and each leaf (1 + 0.5 + 0.5) / 3', () => {
		const csr = csrOf(star(3));
		const values = harmonicCloseness(csr, allPivots(csr));
		expect(values[csr.index.get('center.md')!]).toBeCloseTo(1, 10);
		expect(values[csr.index.get('l0.md')!]).toBeCloseTo(2 / 3, 10);
	});

	it('stays non-zero on a disconnected graph where the textbook formula returns 0', () => {
		// Two components: {a-b} and {c-d-e}; from a only b is reachable.
		const csr = csrOf([
			edge('a.md', 'b.md'),
			edge('c.md', 'd.md'),
			edge('d.md', 'e.md'),
		]);
		const values = harmonicCloseness(csr, allPivots(csr));
		expect(values[csr.index.get('a.md')!]).toBeGreaterThan(0);
		expect(values[csr.index.get('a.md')!]).toBeCloseTo(1 / 4, 10);
	});

	it('returns finite non-negative scores for every note', () => {
		const csr = csrOf([edge('a.md', 'b.md'), edge('b.md', 'c.md'), edge('c.md', 'a.md')]);
		for (const value of harmonicCloseness(csr, allPivots(csr))) {
			expect(Number.isFinite(value)).toBe(true);
			expect(value).toBeGreaterThanOrEqual(0);
		}
	});
});

describe('shortestPathStats', () => {
	it('fills distances and dependencies in one BFS for one pivot', () => {
		const csr = csrOf(star(3));
		const scratch = createBrandesScratch(csr.paths.length);
		const source = csr.index.get('center.md')!;
		const { distanceSum, dependencies } = shortestPathStats(csr, source, scratch);
		// Three leaves at distance 1, and each leaf pair's dependency passes the centre.
		expect(distanceSum).toBe(3);
		expect(dependencies[source]).toBe(3);
		expect(dependencies[csr.index.get('l0.md')!]).toBe(0);
	});
});

describe('empty graph', () => {
	it('returns empty arrays', () => {
		const csr = csrOf([]);
		expect(brandesBetweenness(csr, new Int32Array(0)).length).toBe(0);
		expect(harmonicCloseness(csr, new Int32Array(0)).length).toBe(0);
	});
});

describe('reusable scratch and pivot selection', () => {
	it('allocates one buffer per vertex for a graph of n notes', () => {
		const scratch = createBrandesScratch(3);
		expect(scratch.dist).toHaveLength(3);
		expect(scratch.sigma).toHaveLength(3);
		expect(scratch.order).toHaveLength(3);
		expect(scratch.queue).toHaveLength(3);
		expect(scratch.delta).toHaveLength(3);
	});

	it('draws min(n, k) distinct sorted pivots deterministically per seed', () => {
		const first = Array.from(selectPivots(10, 4, 7));
		expect(first).toHaveLength(4);
		expect(new Set(first).size).toBe(4);
		expect(first).toEqual([...first].sort((a, b) => a - b));
		expect(Array.from(selectPivots(10, 4, 7))).toEqual(first);
		expect(Array.from(selectPivots(10, 4, 8))).not.toEqual(first);
		expect(Array.from(selectPivots(2, 5, 7))).toEqual([0, 1]);
		expect(Array.from(selectPivots(5, 0, 7))).toEqual([]);
	});
});
