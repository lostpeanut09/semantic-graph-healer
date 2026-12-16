import { describe, expect, it } from 'vitest';
import { createGraphView, type GraphView, type GraphSource } from '../../../src/core/detection/graphView';
import type { TypedEdge } from '../../../src/model/graph';
import { createLayoutState, layoutStep, runLayout, type LayoutState } from '../../../src/ui/3d/layout3d';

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

function positionAt(state: LayoutState, note: string): [number, number, number] {
	const i = state.view.sortedNotes.indexOf(note);
	return [state.positions[i * 3]!, state.positions[i * 3 + 1]!, state.positions[i * 3 + 2]!];
}

function distanceBetween(state: LayoutState, a: string, b: string): number {
	const p = positionAt(state, a);
	const q = positionAt(state, b);
	return Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]);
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
		expect(state.displacements.length).toBe(3 * n);
		expect(state.octree.child.length).toBe(state.octree.capacity * 8);
		expect(state.octree.body.length).toBe(state.octree.capacity);
		expect(state.octree.mass.length).toBe(state.octree.capacity);
		expect(state.octree.com.length).toBe(state.octree.capacity * 3);
		expect(state.octree.half.length).toBe(state.octree.capacity);
		expect(state.octree.center.length).toBe(state.octree.capacity * 3);
	});
});

describe('layoutStep', () => {
	it('pulls linked neighbors closer than unlinked pairs after iterations', () => {
		const notes = ['a1.md', 'a2.md', 'a3.md', 'b1.md', 'b2.md', 'b3.md'];
		const links: Array<[string, string]> = [
			['a1.md', 'a2.md'],
			['a2.md', 'a3.md'],
			['a1.md', 'a3.md'],
			['b1.md', 'b2.md'],
			['b2.md', 'b3.md'],
			['b1.md', 'b3.md'],
		];
		const view = graphOf(notes, links);
		const state = createLayoutState(view, { iterations: 80, alphaMin: 0 });
		for (let step = 0; step < 80; step++) layoutStep(state);

		const linkedKeys = new Set<string>();
		const linked: number[] = [];
		for (const note of view.sortedNotes) {
			for (const target of view.out(note)) {
				const key = [note, target].sort().join('|');
				if (linkedKeys.has(key)) continue;
				linkedKeys.add(key);
				linked.push(distanceBetween(state, note, target));
			}
		}
		const unlinked: number[] = [];
		for (let i = 0; i < notes.length; i++) {
			for (let j = i + 1; j < notes.length; j++) {
				const key = [notes[i]!, notes[j]!].sort().join('|');
				if (!linkedKeys.has(key)) unlinked.push(distanceBetween(state, notes[i]!, notes[j]!));
			}
		}

		expect(linked).toHaveLength(6);
		expect(Math.max(...linked)).toBeLessThan(Math.min(...unlinked));
	});

	it('repels two coincident nodes apart without a division by zero', () => {
		const view = graphOf(['a.md', 'b.md', 'c.md'], []);
		const state = createLayoutState(view, { alphaMin: 0 });
		for (let i = 0; i < 2; i++) {
			state.positions[i * 3] = 0.1;
			state.positions[i * 3 + 1] = 0.1;
			state.positions[i * 3 + 2] = 0.1;
		}

		layoutStep(state);

		const distance = distanceBetween(state, 'a.md', 'b.md');
		expect(distance).toBeGreaterThan(0);
		expect(Number.isFinite(distance)).toBe(true);
		expect(state.positions.every(Number.isFinite)).toBe(true);
	});

	it('decays alpha by alphaDecay and goes exactly idle below alphaMin', () => {
		const state = createLayoutState(graphOf(['a.md', 'b.md'], [['a.md', 'b.md']]), {
			alphaStart: 0.5,
			alphaDecay: 0.1,
			alphaMin: 0.2,
		});

		const before = state.alpha;
		layoutStep(state);
		expect(state.alpha).toBeCloseTo(before * (1 - 0.1), 10);

		while (state.alpha >= 0.2) layoutStep(state);
		const snapshot = [...state.positions];
		layoutStep(state);

		expect([...state.positions]).toEqual(snapshot);
		expect(state.displacements.every((value) => value === 0)).toBe(true);
	});

	it('never applies more than maxDisplacement per step, even under extreme repulsion', () => {
		const notes = Array.from({ length: 8 }, (_, i) => `n${i}.md`);
		const links: Array<[string, string]> = [];
		for (let i = 0; i < notes.length; i++) {
			for (let j = i + 1; j < notes.length; j++) links.push([notes[i]!, notes[j]!]);
		}
		const state = createLayoutState(graphOf(notes, links), {
			repulsion: 1e6,
			maxDisplacement: 0.5,
			alphaStart: 1,
			alphaMin: 0,
		});

		for (let step = 0; step < 5; step++) {
			const before = [...state.positions];
			layoutStep(state);
			for (let i = 0; i < notes.length; i++) {
				const delta = Math.hypot(
					state.positions[i * 3]! - before[i * 3]!,
					state.positions[i * 3 + 1]! - before[i * 3 + 1]!,
					state.positions[i * 3 + 2]! - before[i * 3 + 2]!,
				);
				expect(delta).toBeLessThanOrEqual(0.5 + 1e-6);
			}
			expect(state.positions.every(Number.isFinite)).toBe(true);
		}
	});

	it('leaves a lone node in place and pushes an isolated node only away from others', () => {
		const lone = createLayoutState(graphOf(['a.md'], []), { alphaMin: 0 });
		const loneBefore = [...lone.positions];
		layoutStep(lone);
		expect([...lone.positions]).toEqual(loneBefore);

		const pair = createLayoutState(graphOf(['a.md', 'b.md'], []), { alphaMin: 0 });
		const a = positionAt(pair, 'a.md');
		const b = positionAt(pair, 'b.md');
		const away: [number, number, number] = [a[0] - b[0], a[1] - b[1], a[2] - b[2]];

		layoutStep(pair);

		const after = positionAt(pair, 'a.md');
		const moved: [number, number, number] = [after[0] - a[0], after[1] - a[1], after[2] - a[2]];
		expect(moved[0] * away[0] + moved[1] * away[1] + moved[2] * away[2]).toBeGreaterThan(0);
		expect(pair.positions.every(Number.isFinite)).toBe(true);
	});
});

describe('runLayout', () => {
	it('yields after every exhausted slice while still finishing the run', async () => {
		const state = createLayoutState(graphOf(['a.md', 'b.md', 'c.md'], [['a.md', 'b.md']]), {
			iterations: 6,
			alphaMin: 0,
		});
		let clock = 0;
		let yields = 0;

		await runLayout(state, {
			budgetMs: 8,
			now: () => (clock += 100),
			yield: async () => {
				yields += 1;
			},
		});

		expect(yields).toBe(6);
	});

	it('runs exactly the configured iteration count', async () => {
		const view = graphOf(['a.md', 'b.md', 'c.md', 'd.md'], [
			['a.md', 'b.md'],
			['c.md', 'd.md'],
		]);
		const options = { iterations: 5, alphaDecay: 0.01, alphaMin: 0 };
		const state = createLayoutState(view, options);
		const manual = createLayoutState(view, options);
		for (let step = 0; step < 5; step++) layoutStep(manual);

		await runLayout(state, { budgetMs: Number.MAX_SAFE_INTEGER, now: () => 0, yield: async () => {} });

		expect([...state.positions]).toEqual([...manual.positions]);
		expect(state.alpha).toBe(manual.alpha);
	});

	it('produces identical positions for chunked and unchunked runs', async () => {
		const view = graphOf(
			['a.md', 'b.md', 'c.md', 'd.md', 'e.md'],
			[
				['a.md', 'b.md'],
				['b.md', 'c.md'],
				['d.md', 'e.md'],
			],
		);
		const options = { iterations: 12, alphaMin: 0 };
		const unchunked = createLayoutState(view, options);
		const chunked = createLayoutState(view, options);

		await runLayout(unchunked, { budgetMs: Number.MAX_SAFE_INTEGER, now: () => 0, yield: async () => {} });
		let clock = 0;
		await runLayout(chunked, {
			budgetMs: 0,
			now: () => (clock += 100),
			yield: async () => {},
		});

		expect([...chunked.positions]).toEqual([...unchunked.positions]);
	});

	it('stops between chunks when cancelled and returns the finite positions so far', async () => {
		const view = graphOf(['a.md', 'b.md', 'c.md'], [['a.md', 'b.md']]);
		const options = { iterations: 10, alphaDecay: 0, alphaMin: 0 };
		const state = createLayoutState(view, options);
		const manual = createLayoutState(view, options);
		for (let step = 0; step < 2; step++) layoutStep(manual);
		let checks = 0;
		let clock = 0;

		const result = await runLayout(state, {
			budgetMs: 0,
			now: () => (clock += 100),
			yield: async () => {},
			shouldStop: () => (checks += 1) > 2,
		});

		expect(result).toBe(state.positions);
		expect([...state.positions]).toEqual([...manual.positions]);
		expect(state.positions.every(Number.isFinite)).toBe(true);
	});
});
