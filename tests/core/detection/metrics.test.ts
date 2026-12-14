import { describe, expect, it } from 'vitest';
import type { TypedEdge } from '../../../src/model/graph';
import { applyDelta, createAnalysisState, type AnalysisState } from '../../../src/workers/analysisCore';
import { createGraphView } from '../../../src/core/detection/graphView';
import { computeMetrics, summarizeMetrics } from '../../../src/core/detection/metrics';

/**
 * metrics.test.ts - ANL-10: one sorted record per note with degree and
 * community, the Phase 6 fields reserved and absent, and the report summary.
 */

/** An adapter-shaped resolved edge with every field defaulted. */
function edge(source: string, target: string | null, extra: Partial<TypedEdge> = {}): TypedEdge {
	return {
		source,
		target,
		kind: 'explicit',
		confidence: 1,
		linktext: target ?? 'missing',
		provenance: 'body',
		resolved: target !== null,
		...(target === null ? { unresolvedKind: 'doc' as const } : {}),
		...extra,
	};
}

/** Indexes entries into a fresh AnalysisState; an empty edge list still registers the note. */
function stateWith(entries: readonly (readonly [string, readonly TypedEdge[]])[]): AnalysisState {
	const state = createAnalysisState();
	applyDelta(state, {
		upserts: entries.map(([path, edges]) => ({ path, edges: [...edges] })),
		deletes: [],
	});
	return state;
}

describe('computeMetrics', () => {
	it('emits one sorted record per note with degree and community', () => {
		const view = createGraphView(
			stateWith([
				['b.md', [edge('b.md', 'a.md')]],
				['a.md', []],
				['c.md', []],
			]),
		);
		const records = computeMetrics(view, new Map([['a.md', 3]]));
		expect(records.map((record) => record.path)).toEqual(['a.md', 'b.md', 'c.md']);
		expect(records[0]).toStrictEqual({ path: 'a.md', inDegree: 1, outDegree: 0, degree: 1, community: 3 });
		expect(records[2]).toStrictEqual({ path: 'c.md', inDegree: 0, outDegree: 0, degree: 0, community: null });
	});

	it('keeps an isolated record at exactly five keys with no reserved fields', () => {
		const records = computeMetrics(createGraphView(stateWith([['alone.md', []]])), new Map());
		const record = records[0]!;
		expect(Object.keys(record)).toHaveLength(5);
		expect(record).not.toHaveProperty('pageRank');
		expect(record).not.toHaveProperty('betweenness');
	});

	it('counts duplicate edges to one target once', () => {
		const view = createGraphView(
			stateWith([
				['a.md', [edge('a.md', 'b.md'), edge('a.md', 'b.md', { provenance: 'frontmatter' })]],
				['b.md', []],
			]),
		);
		expect(computeMetrics(view, new Map())[0]).toMatchObject({ outDegree: 1, degree: 1 });
	});

	it('stays sorted for a thousand notes inserted in reverse order', () => {
		const paths = Array.from({ length: 1000 }, (_, i) => `note${String(i).padStart(4, '0')}.md`);
		const entries = paths.map((path, i) => [path, i > 0 ? [edge(path, paths[i - 1]!)] : []] as const);
		const records = computeMetrics(createGraphView(stateWith([...entries].reverse())), new Map());
		const sorted = [...paths].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
		expect(records).toHaveLength(1000);
		expect(records.map((record) => record.path)).toEqual(sorted);
	});

	it('never mutates the graph view it reads', () => {
		const view = createGraphView(stateWith([['a.md', [edge('a.md', 'b.md')]], ['b.md', []]]));
		const before = view.sortedNotes;
		computeMetrics(view, new Map());
		expect(view.sortedNotes).toBe(before);
	});

	it('spreads the analysis values into the record only when supplied', () => {
		const view = createGraphView(stateWith([['a.md', [edge('a.md', 'b.md')]], ['b.md', []]]));
		const values = new Map([['a.md', { pageRank: 0.5, betweenness: 0.25 }]]);

		const records = computeMetrics(view, new Map(), values);

		expect(records[0]).toStrictEqual({
			path: 'a.md',
			inDegree: 0,
			outDegree: 1,
			degree: 1,
			community: null,
			pageRank: 0.5,
			betweenness: 0.25,
		});
		// A note with no analysis values keeps exactly the five required keys.
		expect(Object.keys(records[1]!)).toHaveLength(5);
	});
});

describe('summarizeMetrics', () => {
	it('rolls up counters, max degrees, communities, density and band', () => {
		const view = createGraphView(
			stateWith([
				['a.md', [edge('a.md', 'c.md'), edge('a.md', null)]],
				['b.md', [edge('b.md', 'c.md')]],
				['c.md', [edge('c.md', 'a.md')]],
			]),
		);
		const communities = new Map([
			['a.md', 0],
			['b.md', 0],
			['c.md', 1],
		]);
		const summary = summarizeMetrics(view, view.stats, computeMetrics(view, communities));
		expect(summary).toStrictEqual({
			notes: 3,
			edges: 4,
			unresolved: 1,
			maxInDegree: 2,
			maxOutDegree: 1,
			communityCount: 2,
			density: 0.5,
			densityBand: 'hyperlinked',
		});
	});
});
