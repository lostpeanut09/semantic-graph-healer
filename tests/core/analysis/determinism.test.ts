/**
 * Cross-cutting insertion-order determinism: the whole AnalysisReport, the
 * Louvain partition, the sampled pivots and the tie-heavy ranking orders must
 * be byte-identical whether the same edges were indexed forwards or backwards.
 *
 * No single-kernel test can see this class of regression (it lives in Map
 * iteration order, float accumulation order or an unseeded sampler), so this
 * file compares the full report object with toStrictEqual rather than a field.
 */
import { describe, expect, it, vi } from 'vitest';
import { resolveCentralityPlan, selectPivots } from '../../../src/core/analysis/betweenness';
import { DEFAULT_ANALYSIS_CONSTANTS, type AnalysisConstants } from '../../../src/core/analysis/constants';
import { projectUndirected } from '../../../src/core/analysis/projection';
import { runAnalysis } from '../../../src/core/analysis/analyze';
import { createGraphView } from '../../../src/core/detection/graphView';
import { densityRatioOf } from '../../../src/core/detection/health';
import type { TypedEdge } from '../../../src/model/graph';
import {
	analyzeInState,
	applyDelta,
	createAnalysisState,
	partitionFor,
	type AnalysisState,
} from '../../../src/workers/analysisCore';
import { generateSyntheticVault } from '../../fixtures/syntheticVault';

/** The injected clock: every report timestamp is pinned, so only real differences remain. */
const FIXED_NOW = Date.parse('2026-12-13T12:00:00.000Z');

// The 1000-note exact centrality pass is seconds under plain runs and several
// times that under coverage instrumentation: the default 5 s cap is too tight.
vi.setConfig({ testTimeout: 60_000 });

/** One note entry as the fixture emits it. */
type Entry = readonly [string, readonly TypedEdge[]];

/** Indexes entries in the given order; reversing both the notes and each edge list is the anti-order. */
function stateWith(entries: readonly Entry[], reverse = false): AnalysisState {
	const ordered = reverse
		? [...entries].reverse().map(([path, edges]) => [path, [...edges].reverse()] as const)
		: entries;
	const state = createAnalysisState();
	applyDelta(state, {
		upserts: ordered.map(([path, edges]) => ({ path, edges: [...edges] })),
		deletes: [],
	});
	return state;
}

/** A hand-built graph where every ranking input ties: a hub plus symmetric leaf pairs. */
function tieHeavyEntries(): Entry[] {
	const entries: Entry[] = [];
	const edge = (source: string, target: string): TypedEdge => ({
		source,
		target,
		kind: 'explicit',
		confidence: 1,
		linktext: target.replace(/\.md$/, ''),
		provenance: 'body',
		resolved: true,
	});
	const leaves = Array.from({ length: 40 }, (_, position) => `leaf${position}.md`);
	entries.push(['hub.md', leaves.map((leaf) => edge('hub.md', leaf))]);
	for (const [position, leaf] of leaves.entries()) {
		// Each leaf links to the hub and to its symmetric partner: all leaves tie.
		const partner = leaves[(position + 1) % leaves.length]!;
		entries.push([leaf, [edge(leaf, 'hub.md'), edge(leaf, partner)]]);
	}
	return entries;
}

/** The forced-sampling constants: a 10-note exact threshold makes a 1000-note vault sampled. */
const FORCED_CONSTANTS: AnalysisConstants = {
	...DEFAULT_ANALYSIS_CONSTANTS,
	centrality: { ...DEFAULT_ANALYSIS_CONSTANTS.centrality, exactThreshold: 10 },
};

describe('analysis determinism under insertion order', () => {
	const vault = generateSyntheticVault(1000, 42);
	const entries = [...vault.edges.entries()] as Entry[];

	it('produces a deep-equal report with a pinned clock', () => {
		const forward = analyzeInState(stateWith(entries), { now: FIXED_NOW });
		const reversed = analyzeInState(stateWith(entries, true), { now: FIXED_NOW });
		// The whole report, not selected fields: summary, every list, every flag.
		expect(reversed).toStrictEqual(forward);
	});

	it('partitions the graph into deep-equal Louvain labels', () => {
		const forwardState = stateWith(entries);
		const reversedState = stateWith(entries, true);
		const forward = partitionFor(forwardState, createGraphView(forwardState));
		const reversed = partitionFor(reversedState, createGraphView(reversedState));
		expect(reversed.size).toBe(forward.size);
		for (const [path, label] of forward) expect(reversed.get(path)).toBe(label);
	});

	it('selects identical sampled pivots when sampling is forced', () => {
		const pivotsFor = (state: AnalysisState): Int32Array => {
			const graph = createGraphView(state);
			const notes = graph.sortedNotes.length;
			const plan = resolveCentralityPlan(
				notes,
				projectUndirected(graph).edgeCount,
				densityRatioOf(notes, graph.logicalEdgeCount),
				FORCED_CONSTANTS,
			);
			expect(plan.method).toBe(`sampled(${plan.pivots})`);
			return selectPivots(notes, plan.pivots, FORCED_CONSTANTS.pivotSeed);
		};
		const forwardPivots = pivotsFor(stateWith(entries));
		const reversedPivots = pivotsFor(stateWith(entries, true));
		expect(forwardPivots.length).toBeGreaterThan(0);
		expect(Array.from(reversedPivots)).toEqual(Array.from(forwardPivots));
	});

	it('produces a deep-equal report on the forced sampled path', () => {
		const reportFor = (state: AnalysisState): ReturnType<typeof runAnalysis> => {
			const graph = createGraphView(state);
			return runAnalysis({
				graph,
				notes: state.noteFacts,
				constants: FORCED_CONSTANTS,
				communities: partitionFor(state, graph),
				now: FIXED_NOW,
			});
		};
		const forward = reportFor(stateWith(entries));
		const reversed = reportFor(stateWith(entries, true));
		expect(forward.summary.betweennessMethod).toMatch(/^sampled\(\d+\)$/);
		expect(reversed).toStrictEqual(forward);
	});

	it('keeps prediction and authority orders identical on a tie-heavy graph', () => {
		const forward = analyzeInState(stateWith(tieHeavyEntries()), { now: FIXED_NOW });
		const reversed = analyzeInState(stateWith(tieHeavyEntries(), true), { now: FIXED_NOW });
		expect(reversed.authorities).toStrictEqual(forward.authorities);
		expect(reversed.predictions).toStrictEqual(forward.predictions);
		// A tie-heavy list is only meaningful if it is non-empty and actually ordered.
		expect(forward.predictions.length).toBeGreaterThan(0);
		expect(forward.authorities.length).toBeGreaterThan(1);
	});

	it('returns the identical cached report until a delta moves the graph', () => {
		const state = stateWith(tieHeavyEntries());
		const first = analyzeInState(state, { now: FIXED_NOW });
		expect(analyzeInState(state, { now: FIXED_NOW })).toBe(first);
		applyDelta(state, { upserts: [{ path: 'leaf-extra.md', edges: [] }], deletes: [] });
		expect(analyzeInState(state, { now: FIXED_NOW })).not.toBe(first);
	});
});
