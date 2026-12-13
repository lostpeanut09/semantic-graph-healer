import { describe, expect, it } from 'vitest';
import { canonicalizeLabels, detectCommunities } from '../../../src/core/detection/communities';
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
