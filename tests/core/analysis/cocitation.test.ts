import { describe, expect, it } from 'vitest';
import { DEFAULT_ANALYSIS_CONSTANTS, type AnalysisConstants } from '../../../src/core/analysis/constants';
import { computeCocitation, type CocitationRecord } from '../../../src/core/analysis/cocitation';
import type { RankingLookup } from '../../../src/core/analysis/ranking';
import { createGraphView, type GraphView } from '../../../src/core/detection/graphView';
import type { TypedEdge } from '../../../src/model/graph';
import { applyDelta, createAnalysisState, type AnalysisState } from '../../../src/workers/analysisCore';

/**
 * cocitation.test.ts - second-order backlinks: one accumulation pass over
 * shared sources, a hub guard, HTR-ordered partners under a per-note cap, and
 * a deterministic record list carrying its scores.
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

/** An edge whose linktext never resolved to a note. */
function unresolvedEdge(source: string): TypedEdge {
	return { ...edge(source, 'ghost.md'), target: null, resolved: false };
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

/** A lookup whose components default to zero, overridden per test. */
function lookup(overrides: Partial<RankingLookup> = {}): RankingLookup {
	return {
		folderDepthScore: () => 0,
		centralityScore: () => 0,
		...overrides,
	};
}

/** The record for one note, or undefined when it has no partners. */
function recordOf(records: readonly CocitationRecord[], path: string): CocitationRecord | undefined {
	return records.find((record) => record.path === path);
}

/** `count` notes named `prefix00`, `prefix01`, ... zero-padded so code-unit order is numeric. */
function names(prefix: string, count: number): string[] {
	return Array.from({ length: count }, (_, i) => `${prefix}${String(i).padStart(2, '0')}.md`);
}

describe('computeCocitation', () => {
	it('accumulates a shared source pair once with the source count as its score', () => {
		const graph = viewOf([
			edge('s1.md', 'a.md'),
			edge('s1.md', 'b.md'),
			edge('s2.md', 'a.md'),
			edge('s2.md', 'b.md'),
		]);
		const records = computeCocitation(graph, lookup());
		expect(records).toHaveLength(2);
		expect(recordOf(records, 'a.md')!.partners).toEqual([{ path: 'b.md', score: 2 }]);
		expect(recordOf(records, 'b.md')!.partners).toEqual([{ path: 'a.md', score: 2 }]);
		expect(recordOf(records, 'a.md')!.maxScore).toBe(2);
	});

	it('contributes no pairs from a source above the hub guard', () => {
		const graph = viewOf(names('t', 51).map((target) => edge('hub.md', target)));
		expect(computeCocitation(graph, lookup())).toEqual([]);
	});

	it('keeps exactly the pair cap, in rank order, for a note with 60 partners', () => {
		const partners = names('p', 60);
		const edges = partners.flatMap((partner, i) => [
			edge(`s${String(i).padStart(2, '0')}.md`, 'a.md'),
			edge(`s${String(i).padStart(2, '0')}.md`, partner),
		]);
		const record = recordOf(computeCocitation(viewOf(edges), lookup()), 'a.md')!;
		expect(record.partners).toHaveLength(50);
		// Every raw score is 1, so the ranker's path tie-break decides the kept set.
		expect(record.partners[0]!.path).toBe('p00.md');
		expect(record.partners[49]!.path).toBe('p49.md');
	});

	it('bounds a note partner map while accumulating, keeping the best counts', () => {
		// 150 distinct partners: the accumulator is pruned to the cap twice on the
		// way. Three-digit names keep code-unit order numeric, so the unbounded
		// result (all counts 1, path tie-break) is p000..p049 - and the pruned
		// accumulator must keep exactly that set, not an insertion-order slice.
		const partners = Array.from({ length: 150 }, (_, i) => `p${String(i).padStart(3, '0')}.md`);
		const edges = partners.flatMap((partner, i) => [
			edge(`s${String(i).padStart(3, '0')}.md`, 'a.md'),
			edge(`s${String(i).padStart(3, '0')}.md`, partner),
		]);
		const record = recordOf(computeCocitation(viewOf(edges), lookup()), 'a.md')!;
		expect(record.partners).toHaveLength(50);
		expect(record.partners[0]!.path).toBe('p000.md');
		expect(record.partners[49]!.path).toBe('p049.md');
	});

	it('orders partners by the ranker, so a lookup boost outranks a higher raw score', () => {
		const graph = viewOf([
			edge('s1.md', 'a.md'),
			edge('s1.md', 'b.md'),
			edge('s2.md', 'a.md'),
			edge('s2.md', 'b.md'),
			edge('s3.md', 'a.md'),
			edge('s3.md', 'c.md'),
		]);
		const records = computeCocitation(
			graph,
			lookup({ centralityScore: (path) => (path === 'c.md' ? 1 : 0) }),
		);
		const partners = recordOf(records, 'a.md')!.partners;
		expect(partners.map((partner) => partner.path)).toEqual(['c.md', 'b.md']);
		expect(partners.find((partner) => partner.path === 'b.md')!.score).toBe(2);
		expect(partners.find((partner) => partner.path === 'c.md')!.score).toBe(1);
	});

	it('keeps score-1 pairs at the default minScore and drops them at 2', () => {
		const graph = viewOf([edge('s.md', 'a.md'), edge('s.md', 'b.md')]);
		expect(computeCocitation(graph, lookup())).toHaveLength(2);
		const strict: AnalysisConstants = { ...DEFAULT_ANALYSIS_CONSTANTS, cocitationMinScore: 2 };
		expect(computeCocitation(graph, lookup(), strict)).toEqual([]);
	});

	it('never reports an unresolved target as a partner', () => {
		const graph = viewOf([
			edge('a.md', 'b.md'),
			edge('a.md', 'c.md'),
			unresolvedEdge('a.md'),
		]);
		const records = computeCocitation(graph, lookup());
		expect(records.map((record) => record.path)).toEqual(['b.md', 'c.md']);
		for (const record of records) {
			for (const partner of record.partners) expect(partner.path).not.toBe('ghost.md');
		}
	});

	it('is identical under reversed insertion order and skips notes without partners', () => {
		const edges = [
			edge('s1.md', 'a.md'),
			edge('s1.md', 'b.md'),
			edge('s2.md', 'b.md'),
			edge('s2.md', 'c.md'),
			edge('s3.md', 'lonely.md'),
		];
		const forward = computeCocitation(viewOf(edges), lookup());
		const backward = computeCocitation(viewOf([...edges].reverse()), lookup());
		expect(forward).toEqual(backward);
		const paths = forward.map((record) => record.path);
		expect(paths).toEqual([...paths].sort());
		expect(forward.some((record) => record.path === 'lonely.md')).toBe(false);
	});

	it('returns no records on the empty graph', () => {
		expect(computeCocitation(viewOf([]), lookup())).toEqual([]);
	});
});
