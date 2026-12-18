/**
 * 3D view scale bench: layout, LOD planning and geometry building at each
 * scale, median of three, asserted against calibrated absolute budgets.
 *
 * The measured spans are the pure functions the lazy 3D entry calls for one
 * open, with no GPU and no renderer:
 *  - layout: `runLayout` over the shipped iteration count with an injected
 *    immediate yield and a frozen clock, so the span is force math only;
 *  - lod: `planLod` over the view's node/edge counts;
 *  - geometry: `buildNodeInstances` + `buildEdgeSegments` over the planned
 *    subset (visible nodes capped at nodeLimit, edges sampled to edgeLimit).
 * Every timed run gets a fresh untimed setup. The 100k case runs only under
 * `npm run test:scale` (`--mode scale`) so the default suite stays fast.
 */
import { describe, expect, it } from 'vitest';
import {
	createGraphView,
	type GraphView,
	type GraphSource,
} from '../../src/core/detection/graphView';
import type { TypedEdge } from '../../src/model/graph';
import { THREE_D_CONSTANTS } from '../../src/ui/3d/constants';
import {
	buildEdgeSegments,
	buildNodeInstances,
	type VisualEdge,
	type VisualNode,
} from '../../src/ui/3d/geometry';
import {
	createLayoutState,
	runLayout,
	type LayoutOptions,
	type LayoutState,
} from '../../src/ui/3d/layout3d';
import { planLod, sampleEdges, type LodPlan } from '../../src/ui/3d/lod';
import { defaultEdgeColor } from '../../src/ui/3d/palette';
import { generateSyntheticVault } from '../fixtures/syntheticVault';

/** Scale mode is opt-in: `vitest run --mode scale` (the `test:scale` script) adds 100k. */
const SCALE_MODE = (import.meta as { env?: { MODE?: string } }).env?.MODE === 'scale';
const SCALES: readonly number[] = SCALE_MODE ? [1_000, 10_000, 100_000] : [1_000, 10_000];

/** One scale's three budgets in ms: layout, LOD planning and geometry build. */
interface View3dBudget {
	readonly layout: number;
	readonly lod: number;
	readonly geometry: number;
}

/**
 * Budgets in ms, calibrated on 2026-12-17 with 1.5x headroom over the measured
 * median, rounded up to a friendly step. 1k/10k were measured in the default
 * (parallel) suite where they actually run: medians layout 578.4 / 8846.2 ms,
 * lod 0.0 / 0.0 ms, geometry 3.3 / 29.5 ms. The 100k budgets come from the
 * serialized scale run (`--mode scale --no-file-parallelism`): medians layout
 * 155200.5 ms, lod 0.0 ms, geometry 36.0 ms - ~517 ms per synchronous
 * iteration, the recorded worker-follow-up signal if real-vault UAT finds it
 * janky. LOD planning is a fixed handful of comparisons, so its budget is the
 * 1 ms timer granularity floor. A red bench prints its three runs beside the
 * budget so the overrun is named, never silent.
 */
const VIEW3D_BUDGET_MS: Readonly<Record<number, View3dBudget>> = {
	1_000: { layout: 900, lod: 1, geometry: 10 },
	10_000: { layout: 13_300, lod: 1, geometry: 50 },
	100_000: { layout: 233_000, lod: 1, geometry: 60 },
};

/**
 * The default suite runs this bench beside 80+ other files, so wall-clock
 * budgets calibrated in a serialized run are not reproducible there. The
 * calibrated absolute budgets gate `npm run test:scale` (serialized); the
 * parallel suite keeps a contention ceiling so a real multi-fold regression
 * still fails instead of a scheduling hiccup.
 */
const PARALLEL_CONTENTION_FACTOR = 3;

/** The budget enforced in the mode this run is in. */
function budgetFor(scale: number, kind: keyof View3dBudget): number {
	const calibrated = VIEW3D_BUDGET_MS[scale]?.[kind] ?? Number.POSITIVE_INFINITY;
	return SCALE_MODE ? calibrated : calibrated * PARALLEL_CONTENTION_FACTOR;
}

/** The injected chunk seams: an immediate resolved yield and a frozen clock (force math only). */
const IMMEDIATE_CHUNK = {
	budgetMs: Number.MAX_SAFE_INTEGER,
	now: () => 0,
	yield: () => Promise.resolve(),
};

/** Maps the constants surface onto the layout's option bag, exactly like the entry. */
function layoutOptions(): LayoutOptions {
	const { layout } = THREE_D_CONSTANTS;
	return {
		iterations: layout.iterations,
		seed: layout.seed,
		repulsion: layout.repulsion,
		attraction: layout.attraction,
		theta: layout.barnesHutTheta,
		alphaStart: layout.alphaStart,
		alphaDecay: layout.alphaDecay,
		alphaMin: layout.alphaMin,
		maxDisplacement: layout.maxDisplacement,
	};
}

function addAdjacency(map: Map<string, Set<string>>, key: string, value: string): void {
	const existing = map.get(key);
	if (existing === undefined) map.set(key, new Set([value]));
	else existing.add(value);
}

/** One fresh GraphView over `count` synthetic notes, built the way the view loads one. */
function viewAt(count: number): GraphView {
	const fixture = generateSyntheticVault(count, 42);
	const noteEdges = new Map<string, readonly TypedEdge[]>();
	const outAdjacency = new Map<string, Set<string>>();
	const inAdjacency = new Map<string, Set<string>>();
	for (const [source, edges] of fixture.edges) {
		noteEdges.set(source, edges);
		for (const edge of edges) {
			if (edge.target === null) continue;
			addAdjacency(outAdjacency, source, edge.target);
			addAdjacency(inAdjacency, edge.target, source);
		}
	}
	const source: GraphSource = { noteEdges, outAdjacency, inAdjacency };
	return createGraphView(source);
}

/** Median of a non-empty list. */
function median(values: readonly number[]): number {
	return [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? Number.POSITIVE_INFINITY;
}

/** Prints the three samples beside the budget, then asserts the median is under it. */
function assertUnderBudget(scale: number, kind: keyof View3dBudget, runs: readonly number[]): void {
	const measured = median(runs);
	const budget = budgetFor(scale, kind);
	const message =
		`${scale} notes: ${kind} [${runs.map((ms) => ms.toFixed(1)).join(', ')}] ms, ` +
		`median ${measured.toFixed(1)} ms (budget ${budget})`;
	process.stdout.write(`${message}\n`);
	// The parallel suite on a shared CI runner is measurement, not a gate: runner
	// speed varies multi-fold. The calibrated budgets gate `npm run test:scale`.
	if (!SCALE_MODE && process.env.CI) return;
	expect(measured, message).toBeLessThan(budget);
}

/** The inputs one geometry build reads: visible nodes, sampled edges and the position lookup. */
interface GeometrySubset {
	readonly nodes: readonly VisualNode[];
	readonly edges: readonly VisualEdge[];
	readonly positionOf: (key: string) => readonly [number, number, number] | undefined;
}

/** Builds the planned subset exactly like the non-aggregated branch of the lazy entry. */
function geometrySubset(
	view: GraphView,
	positions: Float32Array,
	plan: LodPlan,
): GeometrySubset {
	const noteIndex = new Map<string, number>();
	view.sortedNotes.forEach((path, index) => noteIndex.set(path, index));
	const positionOf = (key: string): readonly [number, number, number] | undefined => {
		const index = noteIndex.get(key);
		if (index === undefined) return undefined;
		return [positions[index * 3]!, positions[index * 3 + 1]!, positions[index * 3 + 2]!];
	};

	const nodes: VisualNode[] = [];
	for (const path of view.sortedNotes.slice(0, plan.nodeLimit)) {
		nodes.push({
			path,
			position: positionOf(path),
			degree: view.outDegree(path) + view.inDegree(path),
			community: null,
		});
	}

	const allEdges: TypedEdge[] = [];
	for (const path of view.sortedNotes) allEdges.push(...view.edgesFrom(path));
	const edges: VisualEdge[] = sampleEdges(allEdges, plan.edgeLimit).map((edge) => ({
		source: edge.source,
		target: edge.target,
		linktext: edge.linktext,
		kind: edge.kind,
		confidence: edge.confidence,
	}));

	return { nodes, edges, positionOf };
}

/** The test timeout tracks the calibrated budgets with the same 3-run span. */
function testTimeout(scale: number): number {
	return (
		(budgetFor(scale, 'layout') + budgetFor(scale, 'lod') + budgetFor(scale, 'geometry')) * 3 +
		180_000
	);
}

describe('view3d scale', () => {
	for (const scale of SCALES) {
		it(
			`lays out, plans LOD and builds geometry for ${scale} notes under budget`,
			async () => {
				// (a) Layout: a fresh GraphView and LayoutState per timed run (untimed setup).
				const layoutRuns: number[] = [];
				let lastState: LayoutState | undefined;
				for (let run = 0; run < 3; run += 1) {
					const view = viewAt(scale);
					const state = createLayoutState(view, layoutOptions());
					const started = performance.now();
					await runLayout(state, IMMEDIATE_CHUNK);
					layoutRuns.push(performance.now() - started);
					lastState = state;
				}
				const state = lastState!;
				const view = state.view;
				const positions = state.positions;
				expect(view.stats.nodes).toBe(scale);

				// (b) LOD planning over the resulting counts.
				const counts = { nodeCount: view.stats.nodes, edgeCount: view.stats.edges };
				const lodRuns: number[] = [];
				let plan: LodPlan | undefined;
				for (let run = 0; run < 3; run += 1) {
					const started = performance.now();
					plan = planLod(counts, null, THREE_D_CONSTANTS.lod);
					lodRuns.push(performance.now() - started);
				}
				const currentPlan = plan!;
				expect(currentPlan.nodeLimit).toBeGreaterThan(0);
				expect(currentPlan.edgeLimit).toBeGreaterThan(0);

				// (c) Geometry builders over the planned subset.
				const emptyRanks: ReadonlyMap<number, number> = new Map();
				const geometryRuns: number[] = [];
				for (let run = 0; run < 3; run += 1) {
					// Fresh planned subset per timed run (untimed setup).
					const subset = geometrySubset(view, positions, currentPlan);
					const started = performance.now();
					const nodeBuffers = buildNodeInstances(
						subset.nodes,
						emptyRanks,
						THREE_D_CONSTANTS.geometry,
					);
					const edgeBuffers = buildEdgeSegments(
						subset.edges,
						subset.positionOf,
						defaultEdgeColor,
					);
					geometryRuns.push(performance.now() - started);
					expect(nodeBuffers.count).toBeGreaterThan(0);
					expect(edgeBuffers.count).toBeGreaterThan(0);
				}

				// All three spans print before any assertion, so a red run names its samples.
				assertUnderBudget(scale, 'layout', layoutRuns);
				assertUnderBudget(scale, 'lod', lodRuns);
				assertUnderBudget(scale, 'geometry', geometryRuns);
			},
			testTimeout(scale),
		);
	}
});
