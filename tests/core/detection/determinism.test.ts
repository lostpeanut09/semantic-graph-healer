/**
 * determinism.test.ts - the acceptance criterion "detection results stable
 * across incremental re-runs" as a property, not an example (05-RESEARCH
 * Pitfalls 1 and 10):
 *
 * 1. three seeded shuffles of one multi-detector graph's upsert order yield a
 *    deep-equal report (findings, health, metrics, summary);
 * 2. adding one unrelated isolated note never removes or rewrites a finding id;
 * 3. two consecutive runs over one context are identical and the first leaves
 *    the context untouched.
 */
import { describe, expect, it } from 'vitest';
import { createDetectionContext } from '../../../src/core/detection/context';
import { createGraphView } from '../../../src/core/detection/graphView';
import { diffReports } from '../../../src/core/detection/report';
import { runDetection } from '../../../src/core/detection/registry';
import type { NoteFacts } from '../../../src/model/noteFacts';
import type { TypedEdge } from '../../../src/model/graph';
import {
	applyDelta,
	createAnalysisState,
	type AnalysisState,
} from '../../../src/workers/analysisCore';
import {
	buildScenario,
	type NoteFactsLike,
	type ScenarioName,
} from '../../fixtures/detectionScenarios';
import { mulberry32 } from '../../../src/core/analysis/random';

/** The injected clock: every report part carries it, so whole permutations can be compared. */
const FIXED_NOW = Date.parse('2026-12-13T12:00:00.000Z');

/** The merged graph's sources: their union fires most detectors at once. */
const MULTI_DETECTOR_SOURCES: readonly ScenarioName[] = [
	'orphan-positive',
	'broken-link-grouped',
	'gap-bypass',
	'reciprocal-missing',
	'cycle-two',
	'black-hole',
	'moc-saturated',
	'taxonomic-skip',
	'branching-next',
	'incongruence-multi-value',
	'bridge-note-positive',
	'isolated-cluster',
	'deviation-scattered',
];

/** Seeded Fisher-Yates: no Math.random, so a failing order reproduces from its seed. */
function shuffled<T>(items: readonly T[], seed: number): T[] {
	const random = mulberry32(seed);
	const result = [...items];
	for (let i = result.length - 1; i > 0; i -= 1) {
		const j = Math.floor(random() * (i + 1));
		const swap = result[i]!;
		result[i] = result[j]!;
		result[j] = swap;
	}
	return result;
}

/** One graph by merging the named scenarios: edges concatenate, facts last write wins. */
function multiDetectorScenario(): {
	edges: Map<string, TypedEdge[]>;
	facts: Map<string, NoteFactsLike>;
} {
	const edges = new Map<string, TypedEdge[]>();
	const facts = new Map<string, NoteFactsLike>();
	for (const name of MULTI_DETECTOR_SOURCES) {
		const scenario = buildScenario(name);
		for (const [path, list] of scenario.edges) {
			edges.set(path, [...(edges.get(path) ?? []), ...list]);
		}
		for (const [path, entry] of scenario.facts) facts.set(path, entry);
	}
	return { edges, facts };
}

/** One AnalysisState built by applying the notes' upserts in exactly the given order. */
function stateFromOrder(
	order: readonly string[],
	edges: ReadonlyMap<string, readonly TypedEdge[]>,
): AnalysisState {
	const state = createAnalysisState();
	applyDelta(state, {
		upserts: order.map((path) => ({
			path,
			edges: [...(edges.get(path) ?? [])] as TypedEdge[],
		})),
		deletes: [],
	});
	return state;
}

/** The detection context over one state, with the fixture's facts and the injected clock. */
function contextFor(state: AnalysisState, facts: ReadonlyMap<string, NoteFactsLike>) {
	return createDetectionContext({
		graph: createGraphView(state),
		notes: new Map<string, NoteFacts>([...facts]),
		now: FIXED_NOW,
	});
}

describe('shuffled delta orders', () => {
	const SEEDS = [7, 42, 2026] as const;

	it('yields a deep-equal report for three seeded permutations of one graph', () => {
		const { edges, facts } = multiDetectorScenario();
		const paths = [...facts.keys()];

		const reports = SEEDS.map((seed) =>
			runDetection(contextFor(stateFromOrder(shuffled(paths, seed), edges), facts)),
		);

		const baseline = reports[0];
		expect(baseline).toBeDefined();
		if (baseline === undefined) return;
		// The property is not vacuous: this graph fires several detectors at once.
		expect(new Set(baseline.findings.map((finding) => finding.kind)).size).toBeGreaterThan(1);

		for (const report of reports.slice(1)) {
			expect(report.findings).toStrictEqual(baseline.findings);
			expect(report.health).toStrictEqual(baseline.health);
			expect(report.metrics).toStrictEqual(baseline.metrics);
			expect(report.summary).toStrictEqual(baseline.summary);
		}
	});
});

describe('id stability', () => {
	it('keeps every previous finding id when one unrelated isolated note appears', () => {
		const { edges, facts } = multiDetectorScenario();
		const state = stateFromOrder([...facts.keys()], edges);
		const first = runDetection(contextFor(state, facts));

		applyDelta(state, { upserts: [{ path: 'zz-unrelated.md', edges: [] }], deletes: [] });
		const second = runDetection(contextFor(state, facts));

		const diff = diffReports(first, second);
		expect(diff.removed).toStrictEqual([]);
		const previousIds = new Set(first.findings.map((finding) => finding.id));
		const survivingIds = new Set(
			[...diff.unchanged, ...diff.added].map((finding) => finding.id),
		);
		for (const id of previousIds) expect(survivingIds.has(id)).toBe(true);
	});
});

describe('repeated runs', () => {
	it('is identical twice over one context and leaves the context untouched', () => {
		const { edges, facts } = multiDetectorScenario();
		const state = stateFromOrder([...facts.keys()], edges);
		const context = contextFor(state, facts);
		const rawEdgeLengths = [...state.noteEdges.keys()].map(
			(path) => context.graph.edgesFrom(path).length,
		);
		const sizes = {
			notes: context.notes.size,
			communities: context.communities.size,
			components: context.derived.components.length,
			stronglyConnected: context.derived.stronglyConnected.length,
			articulation: context.derived.articulation.size,
		};

		const first = runDetection(context);
		const second = runDetection(context);

		expect(second).toStrictEqual(first);
		expect(context.notes.size).toBe(sizes.notes);
		expect(context.communities.size).toBe(sizes.communities);
		expect(context.derived.components.length).toBe(sizes.components);
		expect(context.derived.stronglyConnected.length).toBe(sizes.stronglyConnected);
		expect(context.derived.articulation.size).toBe(sizes.articulation);
		expect(
			[...state.noteEdges.keys()].map((path) => context.graph.edgesFrom(path).length),
		).toStrictEqual(rawEdgeLengths);
	});
});
