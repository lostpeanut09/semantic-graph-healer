import { describe, expect, it } from 'vitest';
import { expandCandidates, type ExpandedCandidate } from '../../../src/core/analysis/candidates';
import {
	DEFAULT_ANALYSIS_CONSTANTS,
	type AnalysisConstants,
} from '../../../src/core/analysis/constants';
import {
	projectUndirected,
	type UndirectedProjection,
} from '../../../src/core/analysis/projection';
import { createGraphView, type GraphView } from '../../../src/core/detection/graphView';
import type { TypedEdge } from '../../../src/model/graph';
import { applyDelta, createAnalysisState, type AnalysisState } from '../../../src/workers/analysisCore';

/**
 * candidates.test.ts - the shared distance-2 pass: neighbours of neighbours
 * behind a hub guard, merged counts, a deterministic (count desc, path asc)
 * order and a configured cap.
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

/** The undirected projection over the indexed edges. */
function projectionOf(
	edges: readonly TypedEdge[],
	isolated: readonly string[] = [],
): UndirectedProjection {
	return projectUndirected(viewOf(edges, isolated));
}

/** Candidates for one note, expanding its own projection neighbours. */
function candidatesFor(
	note: string,
	edges: readonly TypedEdge[],
	constants: AnalysisConstants = DEFAULT_ANALYSIS_CONSTANTS,
): ExpandedCandidate[] {
	const projection = projectionOf(edges);
	const neighbours = projection.adjacency.get(note) ?? [];
	return expandCandidates(note, neighbours, projection, constants);
}

/** `count` notes named `prefix00`, `prefix01`, ... zero-padded so code-unit order is numeric. */
function names(prefix: string, count: number): string[] {
	return Array.from({ length: count }, (_, i) => `${prefix}${String(i).padStart(2, '0')}.md`);
}

describe('expandCandidates', () => {
	const diamond: TypedEdge[] = [
		edge('u.md', 'a.md'),
		edge('u.md', 'b.md'),
		edge('a.md', 'x.md'),
		edge('a.md', 'y.md'),
		edge('b.md', 'x.md'),
	];

	it('finds neighbours of neighbours and excludes the existing neighbours', () => {
		const candidates = candidatesFor('u.md', diamond);
		expect(candidates).toHaveLength(2);
		expect(candidates.map((candidate) => candidate.path)).toEqual(['x.md', 'y.md']);
		expect(candidates.map((candidate) => candidate.commonCount)).toEqual([2, 1]);
		const paths = candidates.map((candidate) => candidate.path);
		expect(paths).not.toContain('a.md');
		expect(paths).not.toContain('b.md');
	});

	it('merges every path reaching the same candidate into one count, never duplicating it', () => {
		const entries = candidatesFor('u.md', diamond).filter((candidate) => candidate.path === 'x.md');
		expect(entries).toHaveLength(1);
		expect(entries[0]!.commonCount).toBe(2);
	});

	it('skips expansion through a neighbour above the hub guard', () => {
		const targets = names('t', 500);
		const edges = [edge('u.md', 'hub.md'), ...targets.map((target) => edge('hub.md', target))];
		// hub.md has degree 501 (500 targets + u.md): above the 500 guard.
		expect(candidatesFor('u.md', edges)).toEqual([]);
	});

	it('expands a neighbour at exactly the hub guard', () => {
		const targets = names('t', 499);
		const edges = [edge('u.md', 'hub.md'), ...targets.map((target) => edge('hub.md', target))];
		// hub.md has degree exactly 500: the guard skips only degrees above it.
		const widened: AnalysisConstants = { ...DEFAULT_ANALYSIS_CONSTANTS, predictionMaxScored: 1000 };
		expect(candidatesFor('u.md', edges, widened)).toHaveLength(499);
	});

	it('caps the ordered result at predictionMaxScored', () => {
		const targets = names('t', 10);
		const edges = [edge('u.md', 'a.md'), ...targets.map((target) => edge('a.md', target))];
		const capped: AnalysisConstants = { ...DEFAULT_ANALYSIS_CONSTANTS, predictionMaxScored: 2 };
		const candidates = candidatesFor('u.md', edges, capped);
		expect(candidates).toHaveLength(2);
		// Every count is 1, so the path tie-break decides which two are kept.
		expect(candidates.map((candidate) => candidate.path)).toEqual(['t00.md', 't01.md']);
	});

	it('orders by common-neighbour count descending, then path ascending', () => {
		const edges = [
			edge('u.md', 'a.md'),
			edge('u.md', 'b.md'),
			edge('a.md', 'z.md'),
			edge('b.md', 'z.md'),
			edge('a.md', 'y.md'),
			edge('a.md', 'w.md'),
		];
		expect(candidatesFor('u.md', edges).map((candidate) => candidate.path)).toEqual([
			'z.md',
			'w.md',
			'y.md',
		]);
	});

	it('is deep-equal under reversed insertion order', () => {
		const forward = candidatesFor('u.md', diamond);
		const backward = candidatesFor('u.md', [...diamond].reverse());
		expect(forward).toEqual(backward);
	});

	it('returns an empty array for a note with no second-order candidates', () => {
		const lonely = projectionOf([], ['lonely.md']);
		expect(
			expandCandidates('lonely.md', lonely.adjacency.get('lonely.md') ?? [], lonely),
		).toEqual([]);
		const triangle = [edge('u.md', 'a.md'), edge('u.md', 'b.md'), edge('a.md', 'b.md')];
		// Every second-order note of u is already its neighbour in a triangle.
		expect(candidatesFor('u.md', triangle)).toEqual([]);
	});
});
