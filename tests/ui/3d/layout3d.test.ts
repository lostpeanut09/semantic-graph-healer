import { describe, expect, it } from 'vitest';
import { createGraphView, type GraphView, type GraphSource } from '../../../src/core/detection/graphView';
import type { TypedEdge } from '../../../src/model/graph';
import { createLayoutState } from '../../../src/ui/3d/layout3d';

function edge(source: string, target: string): TypedEdge {
	return {
		source,
		target,
		kind: 'explicit',
		confidence: 1,
		linktext: target,
		provenance: 'body',
		resolved: true,
	};
}

/** Builds a GraphView from an explicit note list and directed link pairs. */
function graphOf(notes: readonly string[], links: ReadonlyArray<readonly [string, string]>): GraphView {
	const noteEdges = new Map<string, TypedEdge[]>();
	const out = new Map<string, Set<string>>();
	const incoming = new Map<string, Set<string>>();
	for (const note of notes) noteEdges.set(note, []);
	for (const [source, target] of links) {
		let list = noteEdges.get(source);
		if (!list) {
			list = [];
			noteEdges.set(source, list);
		}
		list.push(edge(source, target));
		let outgoing = out.get(source);
		if (!outgoing) {
			outgoing = new Set();
			out.set(source, outgoing);
		}
		outgoing.add(target);
		let inbound = incoming.get(target);
		if (!inbound) {
			inbound = new Set();
			incoming.set(target, inbound);
		}
		inbound.add(source);
		if (!noteEdges.has(target)) noteEdges.set(target, []);
	}
	const source: GraphSource = { noteEdges, outAdjacency: out, inAdjacency: incoming };
	return createGraphView(source);
}

describe('createLayoutState', () => {
	it('seeds identical positions for one seed and different positions for another', () => {
		const view = graphOf(
			['a.md', 'b.md', 'c.md'],
			[
				['a.md', 'b.md'],
				['b.md', 'c.md'],
			],
		);

		const first = createLayoutState(view, { seed: 42 });
		const again = createLayoutState(view, { seed: 42 });
		const other = createLayoutState(view, { seed: 43 });

		expect([...first.positions]).toEqual([...again.positions]);
		expect([...first.positions]).not.toEqual([...other.positions]);
	});

	it('keeps every position finite for empty, one-node and two-node graphs', () => {
		const views = [
			graphOf([], []),
			graphOf(['a.md'], []),
			graphOf(['a.md', 'b.md'], [['a.md', 'b.md']]),
		];

		for (const view of views) {
			const state = createLayoutState(view);
			expect(state.positions.every(Number.isFinite)).toBe(true);
			expect(state.displacements.every(Number.isFinite)).toBe(true);
		}
	});

	it('indexes nodes by sorted note path, so shuffled edge input seeds identically', () => {
		const notes = ['a.md', 'b.md', 'c.md', 'd.md'];
		const ordered = graphOf(notes, [
			['a.md', 'b.md'],
			['b.md', 'c.md'],
			['c.md', 'd.md'],
		]);
		const shuffled = graphOf(notes, [
			['c.md', 'd.md'],
			['a.md', 'b.md'],
			['b.md', 'c.md'],
		]);

		expect([...createLayoutState(ordered).positions]).toEqual([...createLayoutState(shuffled).positions]);
	});

	it('preallocates every buffer at its exact size, so no loop can grow one', () => {
		const view = graphOf(
			['a.md', 'b.md', 'c.md', 'd.md', 'e.md'],
			[
				['a.md', 'b.md'],
				['c.md', 'd.md'],
			],
		);
		const n = view.sortedNotes.length;
		const state = createLayoutState(view);

		expect(state.positions.length).toBe(3 * n);
		expect(state.displacements.length).toBe(n);
		expect(state.octree.child.length).toBe(state.octree.capacity * 8);
		expect(state.octree.body.length).toBe(state.octree.capacity);
		expect(state.octree.mass.length).toBe(state.octree.capacity);
		expect(state.octree.com.length).toBe(state.octree.capacity * 3);
		expect(state.octree.half.length).toBe(state.octree.capacity);
		expect(state.octree.center.length).toBe(state.octree.capacity * 3);
	});
});
