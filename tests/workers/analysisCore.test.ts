import { describe, expect, it } from 'vitest';
import {
	applyDelta,
	createAnalysisState,
	graphStats,
	handleRequest,
} from '../../src/workers/analysisCore';
import type { TypedEdge } from '../../src/model/graph';

const edge = (over: Partial<TypedEdge> = {}): TypedEdge => ({
	source: 'a.md',
	target: 'b.md',
	kind: 'explicit',
	confidence: 1,
	linktext: 'b',
	provenance: 'body',
	resolved: true,
	...over,
});

describe('analysis core', () => {
	it('starts empty', () => {
		expect(graphStats(createAnalysisState())).toEqual({ nodes: 0, edges: 0, unresolved: 0 });
	});

	it('indexes a note upsert', () => {
		const state = createAnalysisState();
		const stats = applyDelta(state, {
			upserts: [{ path: 'a.md', edges: [edge(), edge({ target: 'c.md' })] }],
			deletes: [],
		});
		expect(stats).toEqual({ nodes: 1, edges: 2, unresolved: 0 });
	});

	it('re-applying the same note is idempotent', () => {
		const state = createAnalysisState();
		const delta = { upserts: [{ path: 'a.md', edges: [edge()] }], deletes: [] };
		applyDelta(state, delta);
		expect(applyDelta(state, delta)).toEqual({ nodes: 1, edges: 1, unresolved: 0 });
	});

	it('removes a deleted note contribution', () => {
		const state = createAnalysisState();
		applyDelta(state, { upserts: [{ path: 'a.md', edges: [edge()] }], deletes: [] });
		expect(applyDelta(state, { upserts: [], deletes: ['a.md'] })).toEqual({
			nodes: 0,
			edges: 0,
			unresolved: 0,
		});
	});

	it('tracks unresolved edges with null targets', () => {
		const state = createAnalysisState();
		const stats = applyDelta(state, {
			upserts: [
				{ path: 'a.md', edges: [edge({ target: null, resolved: false, unresolvedKind: 'doc' })] },
			],
			deletes: [],
		});
		expect(stats).toEqual({ nodes: 1, edges: 1, unresolved: 1 });
	});

	it('maintains in and out adjacency across updates', () => {
		const state = createAnalysisState();
		applyDelta(state, {
			upserts: [
				{
					path: 'a.md',
					edges: [edge(), edge({ target: 'c.md' }), edge({ target: null, resolved: false })],
				},
			],
			deletes: [],
		});
		expect([...(state.outAdjacency.get('a.md') ?? [])]).toEqual(['b.md', 'c.md']);
		expect([...(state.inAdjacency.get('b.md') ?? [])]).toEqual(['a.md']);

		// A re-upsert replaces the old contribution instead of accumulating it.
		applyDelta(state, {
			upserts: [{ path: 'a.md', edges: [edge({ target: 'd.md' })] }],
			deletes: [],
		});
		expect(state.inAdjacency.has('b.md')).toBe(false);
		expect([...(state.inAdjacency.get('d.md') ?? [])]).toEqual(['a.md']);
		expect([...(state.outAdjacency.get('a.md') ?? [])]).toEqual(['d.md']);
	});

	it('handleRequest echoes the request id', () => {
		const response = handleRequest(createAnalysisState(), { id: 42, kind: 'ping', payload: null });
		expect(response.id).toBe(42);
		expect(response.kind).toBe('ok');
	});

	it('handleRequest applies a delta and reports stats', () => {
		const response = handleRequest(createAnalysisState(), {
			id: 9,
			kind: 'apply',
			payload: { upserts: [{ path: 'a.md', edges: [edge()] }], deletes: [] },
		});
		expect(response).toEqual({ id: 9, kind: 'ok', stats: { nodes: 1, edges: 1, unresolved: 0 } });
	});
});
