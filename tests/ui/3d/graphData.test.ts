import { describe, expect, it } from 'vitest';
import type { GraphView } from '../../../src/core/detection/graphView';
import type { TopologicalMetricRecord } from '../../../src/core/detection/types';
import { err, ok, type Result } from '../../../src/model/errors';
import type { EdgeKind, TypedEdge } from '../../../src/model/graph';
import { communityByPath, loadGraphData, type GraphDataDeps } from '../../../src/ui/3d/graphData';
import { rankCommunities } from '../../../src/ui/3d/palette';

function edge(source: string, target: string | null, kind: EdgeKind = 'explicit'): TypedEdge {
	return {
		source,
		target,
		kind,
		confidence: 1,
		linktext: target ?? 'missing',
		provenance: 'body',
		resolved: target !== null,
	};
}

/** A fake metadata source: a per-path result, `ok([])` for any unlisted path, and a call log. */
function fakeEdges(results: Record<string, Result<TypedEdge[]>>) {
	const calls: string[] = [];
	const edgesForPath = (path: string): Result<TypedEdge[]> => {
		calls.push(path);
		return results[path] ?? ok([]);
	};
	return { edgesForPath, calls };
}

/** Builds the loader's dependencies around the fake source, tracking what it read. */
function deps(
	files: readonly string[],
	results: Record<string, Result<TypedEdge[]>>,
	extra: Partial<GraphDataDeps> = {},
): { deps: GraphDataDeps; calls: string[] } {
	const fake = fakeEdges(results);
	return { deps: { files: () => files, edgesForPath: fake.edgesForPath, ...extra }, calls: fake.calls };
}

/** The view's observable data without its closures, so two runs compare deep-equal. */
function snapshot(view: GraphView) {
	return {
		stats: view.stats,
		notes: view.sortedNotes,
		logicalEdgeCount: view.logicalEdgeCount,
		out: view.sortedNotes.map((path) => view.out(path)),
		in: view.sortedNotes.map((path) => view.in(path)),
		outDegree: view.sortedNotes.map((path) => view.outDegree(path)),
		inDegree: view.sortedNotes.map((path) => view.inDegree(path)),
		edges: view.sortedNotes.map((path) => view.edgesFrom(path)),
	};
}

describe('loadGraphData', () => {
	it('assembles a sorted GraphView with exact degrees from a fake source', async () => {
		const { deps: loader } = deps(['b.md', 'a.md', 'c.md'], {
			'a.md': ok([edge('a.md', 'b.md'), edge('a.md', 'c.md'), edge('a.md', 'b.md')]),
			'b.md': ok([edge('b.md', 'c.md')]),
			'c.md': ok([]),
		});

		const loaded = await loadGraphData(loader);

		// Joined so the RED diagnostic stays a single TAP line the evidence parser accepts.
		expect(loaded.view.sortedNotes.join(',')).toBe('a.md,b.md,c.md');
		expect(loaded.view.out('a.md')).toEqual(['b.md', 'c.md']);
		expect(loaded.view.outDegree('a.md')).toBe(2);
		expect(loaded.view.inDegree('c.md')).toBe(2);
		expect(loaded.view.logicalEdgeCount).toBe(3);
		expect(loaded.view.edgesFrom('a.md')).toHaveLength(3);
		expect(loaded.skippedPaths).toBe(0);
		expect(loaded.truncatedNotes).toBe(0);
	});

	it('skips and counts unreadable or throwing paths without rejecting', async () => {
		const edgesForPath = (path: string): Result<TypedEdge[]> => {
			if (path === 'throws.md') throw new Error('metadata exploded');
			if (path === 'bad.md') return err({ kind: 'vault', message: 'boom' });
			return path === 'a.md' ? ok([edge('a.md', 'b.md')]) : ok([]);
		};

		const loaded = await loadGraphData({
			files: () => ['a.md', 'bad.md', 'throws.md', 'b.md'],
			edgesForPath,
		});

		expect(loaded.skippedPaths).toBe(2);
		expect(loaded.view.sortedNotes).toEqual(['a.md', 'b.md']);
		expect(loaded.view.out('a.md')).toEqual(['b.md']);
	});

	it('returns an empty view when no note is readable', async () => {
		const empty = await loadGraphData({ files: () => [], edgesForPath: () => ok([]) });
		expect(empty.view.stats.nodes).toBe(0);
		expect(empty.view.sortedNotes).toEqual([]);
		expect(empty.skippedPaths).toBe(0);

		const unreadable = await loadGraphData({
			files: () => ['x.md', 'y.md'],
			edgesForPath: () => err({ kind: 'not_found', path: 'x.md' }),
		});
		expect(unreadable.view.stats.nodes).toBe(0);
		expect(unreadable.skippedPaths).toBe(2);
	});

	it('yields per exhausted slice and produces the same view as an unbounded run', async () => {
		const files = ['n1.md', 'n2.md', 'n3.md', 'n4.md', 'n5.md'];
		const results: Record<string, Result<TypedEdge[]>> = {};
		files.forEach((path, index) => {
			const target = files[(index + 1) % files.length] ?? path;
			results[path] = ok([edge(path, target)]);
		});

		const unbounded = await loadGraphData(deps(files, results).deps);

		let clock = 0;
		let yields = 0;
		const chunked = await loadGraphData(
			deps(files, results, {
				chunk: {
					budgetMs: 8,
					now: () => (clock += 10),
					yield: async () => {
						yields += 1;
					},
				},
			}).deps,
		);

		expect(yields).toBe(files.length);
		expect(snapshot(chunked.view)).toEqual(snapshot(unbounded.view));
	});

	it('is order-independent and reads only the first sorted maxNodes', async () => {
		const results = { 'a.md': ok([edge('a.md', 'b.md')]), 'b.md': ok([edge('b.md', 'a.md')]) };
		const forward = await loadGraphData(deps(['a.md', 'b.md'], results).deps);
		const backward = await loadGraphData(deps(['b.md', 'a.md'], results).deps);
		expect(snapshot(backward.view)).toEqual(snapshot(forward.view));

		const capped = deps(
			['c.md', 'a.md', 'b.md'],
			{ 'a.md': ok([edge('a.md', 'b.md')]), 'b.md': ok([]), 'c.md': ok([edge('c.md', 'a.md')]) },
			{ maxNodes: 2 },
		);
		const loaded = await loadGraphData(capped.deps);

		expect(capped.calls).toEqual(['a.md', 'b.md']);
		expect(loaded.view.sortedNotes).toEqual(['a.md', 'b.md']);
		expect(loaded.truncatedNotes).toBe(1);
	});

	it('adds no filtering of its own: createGraphView filters self-links and non-note targets', async () => {
		const raw = [
			edge('a.md', 'a.md'),
			edge('a.md', 'b.md'),
			edge('a.md', 'missing.md'),
			edge('a.md', null),
		];
		const loaded = await loadGraphData(
			deps(['a.md', 'b.md'], { 'a.md': ok(raw), 'b.md': ok([]) }).deps,
		);

		expect(loaded.view.sortedNotes).toEqual(['a.md', 'b.md']);
		expect(loaded.view.out('a.md')).toEqual(['b.md']);
		expect(loaded.view.in('a.md')).toEqual([]);
		expect(loaded.view.isNote('missing.md')).toBe(false);
		expect(loaded.view.edgesFrom('a.md')).toHaveLength(4);
		expect(loaded.view.stats.unresolved).toBe(1);
	});
});

describe('communityByPath', () => {
	function metric(path: string, community: number | null): TopologicalMetricRecord {
		return { path, inDegree: 0, outDegree: 0, degree: 0, community };
	}

	it('maps each path to its community, the last row winning and null preserved', () => {
		const lookup = communityByPath([metric('a.md', 3), metric('b.md', null), metric('a.md', 7)]);

		expect(lookup.get('a.md')).toBe(7);
		expect(lookup.get('b.md')).toBeNull();
		expect(lookup.size).toBe(2);
	});

	it('returns an empty map for an empty, null or undefined report', () => {
		expect(communityByPath([]).size).toBe(0);
		expect(communityByPath(null).size).toBe(0);
		expect(communityByPath(undefined).size).toBe(0);
	});

	it('leaves paths absent from the metrics absent, never zero-filled', () => {
		const lookup = communityByPath([metric('a.md', 0)]);

		expect(lookup.has('z.md')).toBe(false);
		expect(lookup.get('z.md')).toBeUndefined();
		expect(lookup.get('a.md')).toBe(0);
	});

	it('feeds rankCommunities unchanged: the larger community ranks first', () => {
		const ranks = rankCommunities(
			communityByPath([metric('a.md', 1), metric('b.md', 1), metric('c.md', 2)]),
		);

		expect(ranks.get(1)).toBe(0);
		expect(ranks.get(2)).toBe(1);
	});
});
