import { describe, expect, it } from 'vitest';
import {
	analyzeInState,
	applyDelta,
	applyFactsToState,
	createAnalysisState,
	detectInState,
	graphStats,
	handleRequest,
	partitionFor,
} from '../../src/workers/analysisCore';
import { createGraphView } from '../../src/core/detection/graphView';
import type { NoteFacts } from '../../src/model/noteFacts';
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

const facts = (path: string, over: Partial<NoteFacts> = {}): NoteFacts => ({
	path,
	name: path.replace(/\.md$/, ''),
	folder: '',
	tags: [],
	frontmatter: { multiValueKeys: [], scalars: {} },
	mtime: 1,
	...over,
	headings: over.headings ?? [],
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

describe('analysis core memoization', () => {
	/** A small indexed graph: a -> b -> c. */
	function populated(): ReturnType<typeof createAnalysisState> {
		const state = createAnalysisState();
		applyDelta(state, {
			upserts: [
				{ path: 'a.md', edges: [edge({ source: 'a.md', target: 'b.md' })] },
				{ path: 'b.md', edges: [edge({ source: 'b.md', target: 'c.md' })] },
				{ path: 'c.md', edges: [] },
			],
			deletes: [],
		});
		return state;
	}

	it('reuses the partition for an unchanged graph version', () => {
		const state = populated();
		const view = createGraphView(state);
		const first = partitionFor(state, view);
		expect(partitionFor(state, view)).toBe(first);
	});

	it('recomputes the partition after a topology change', () => {
		const state = populated();
		const first = partitionFor(state, createGraphView(state));
		applyDelta(state, {
			upserts: [{ path: 'd.md', edges: [edge({ source: 'd.md', target: 'a.md' })] }],
			deletes: [],
		});
		expect(partitionFor(state, createGraphView(state))).not.toBe(first);
	});

	it('keeps the partition across a facts-only change but drops the cached report', () => {
		const state = populated();
		const partition = partitionFor(state, createGraphView(state));
		const report = analyzeInState(state);

		applyFactsToState(state, [facts('a.md', { tags: ['moc'] })]);

		// Facts are metadata: the topology-keyed partition survives...
		expect(partitionFor(state, createGraphView(state))).toBe(partition);
		// ...but the report consumes facts, so its cache entry must not.
		expect(analyzeInState(state)).not.toBe(report);
	});

	it('returns the identical report for an unchanged state and invalidates it on a delta', () => {
		const state = populated();
		const first = analyzeInState(state);
		expect(analyzeInState(state)).toBe(first);
		applyDelta(state, { upserts: [{ path: 'b.md', edges: [] }], deletes: [] });
		expect(analyzeInState(state)).not.toBe(first);
	});

	it('shares the memoized partition between detect and analyze', () => {
		const state = populated();
		detectInState(state);
		const partition = partitionFor(state, createGraphView(state));
		detectInState(state);
		analyzeInState(state);
		expect(partitionFor(state, createGraphView(state))).toBe(partition);
	});
});

describe('analysis core facts and detection', () => {
	it('applies facts beside the adjacency maps without moving the counters', () => {
		const state = createAnalysisState();
		applyDelta(state, { upserts: [{ path: 'a.md', edges: [edge()] }], deletes: [] });
		const before = graphStats(state);

		expect(applyFactsToState(state, [facts('a.md')])).toEqual(before);
		expect(state.noteFacts.size).toBe(1);
	});

	it('re-applying the same facts is idempotent and last write wins', () => {
		const state = createAnalysisState();
		applyFactsToState(state, [facts('a.md'), facts('a.md', { tags: ['moc'] })]);
		applyFactsToState(state, [facts('a.md', { tags: ['moc'] })]);

		expect(state.noteFacts.size).toBe(1);
		expect(state.noteFacts.get('a.md')?.tags).toEqual(['moc']);
	});

	it('drops a deleted note facts with its edges (WR-03)', () => {
		const state = createAnalysisState();
		applyDelta(state, { upserts: [{ path: 'a.md', edges: [edge()] }], deletes: [] });
		applyFactsToState(state, [facts('a.md')]);

		applyDelta(state, { upserts: [], deletes: ['a.md'] });

		expect(state.noteFacts.has('a.md')).toBe(false);
	});

	it('handleRequest applies a facts batch and reports unchanged stats', () => {
		const state = createAnalysisState();
		applyDelta(state, { upserts: [{ path: 'a.md', edges: [edge()] }], deletes: [] });
		const response = handleRequest(state, {
			id: 10,
			kind: 'facts',
			payload: { notes: [facts('a.md', { tags: ['topic'] })] },
		});

		expect(response).toEqual({ id: 10, kind: 'ok', stats: { nodes: 1, edges: 1, unresolved: 0 } });
		expect(state.noteFacts.get('a.md')?.tags).toEqual(['topic']);
	});

	it('answers a detect request with an orphan report over the indexed graph', () => {
		const state = createAnalysisState();
		applyDelta(state, { upserts: [{ path: 'lonely.md', edges: [] }], deletes: [] });

		const response = handleRequest(state, { id: 3, kind: 'detect', payload: { options: {} } });
		expect(response.kind).toBe('detected');
		if (response.kind !== 'detected') return;
		expect(response.report.findings.map((finding) => finding.kind)).toContain('orphan');
		expect(response.report.graph).toEqual(graphStats(state));
		expect(response.report.detectorErrors).toEqual([]);
	});

	it('keeps facts in the state so a detect sees them', () => {
		const state = createAnalysisState();
		applyDelta(state, {
			upserts: [
				{ path: 'moc.md', edges: [edge({ source: 'moc.md', target: 'child.md' })] },
				{ path: 'child.md', edges: [] },
			],
			deletes: [],
		});
		applyFactsToState(state, [facts('moc.md', { tags: ['moc'] })]);

		const response = handleRequest(state, {
			id: 4,
			kind: 'detect',
			payload: { options: { now: 5 } },
		});
		if (response.kind !== 'detected') throw new Error('expected a detected response');
		expect(response.report.factCoverage).toEqual({ notesWithFacts: 1, totalNotes: 2 });
		// An injected clock stamp wins over the wall clock, keeping reports reproducible.
		expect(response.report.generatedAt).toBe(5);
		expect(state.noteFacts.has('moc.md')).toBe(true);
	});
});
