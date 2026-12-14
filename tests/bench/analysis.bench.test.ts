/**
 * Analysis scale gate: one production-shaped analysis pass at each scale,
 * median of three, asserted against an absolute budget.
 *
 * The measured span is `analyzeInState` - the worker's whole per-request cost
 * (GraphView + memoized partition + every kernel + report assembly). Detect
 * keeps its own bench and its own budget line; this file asserts nothing about
 * it. The 100k case runs only under `npm run test:scale` (`--mode scale`) so
 * the default suite stays fast.
 *
 * Every timed run builds a FRESH state first (untimed). `analyzeInState`
 * memoizes its report per (version, factsRevision, options), so reusing one
 * state would time a cache hit for runs 2 and 3 - O(1) work that a real
 * regression could never fail. Each timed run then proves the cache is live for
 * its state (a repeat call returns the identical object), so a fresh state's
 * timed call was necessarily a miss; only one report is retained at a time
 * because a 100k report is large and three of them would measure GC pressure.
 */
import { describe, expect, it } from 'vitest';
import { analyzeInState, applyDelta, createAnalysisState, type AnalysisState } from '../../src/workers/analysisCore';
import { generateSyntheticVault } from '../fixtures/syntheticVault';

/** Scale mode is opt-in: `vitest run --mode scale` (the `test:scale` script) adds 100k. */
const SCALE_MODE = (import.meta as { env?: { MODE?: string } }).env?.MODE === 'scale';
const SCALES: readonly number[] = SCALE_MODE ? [1_000, 10_000, 100_000] : [1_000, 10_000];

/**
 * Budgets in ms, calibrated on 2026-12-14 with 1.5x headroom over the measured
 * median, rounded to the nearest 100 ms. 1k/10k are calibrated in the default
 * (parallel) suite where they actually run: medians 773.1 / 6802.7 ms - the
 * same bench serialized measures 479.1 / 4164.8 ms, so contention costs ~1.7x
 * and a tighter budget would flake. The 100k budget is calibrated on the
 * serialized scale run: median 131169.1 ms, dominated by the Louvain partition
 * (~66 s) plus every kernel and report assembly. A red bench prints its three
 * runs beside the budget so the overrun is named, never silent.
 */
const ANALYSIS_BUDGET_MS: Readonly<Record<number, number>> = {
	1_000: 1_200,
	10_000: 10_200,
	100_000: 196_800,
};

/**
 * The default suite runs this bench beside 80+ other files, so wall-clock
 * budgets calibrated in a serialized run are not reproducible there (the 10k
 * median already moved from 3530 to 6803 ms under contention). The calibrated
 * absolute budgets gate `npm run test:scale` (serialized); the parallel suite
 * keeps a contention ceiling so a real multi-fold regression still fails
 * instead of a scheduling hiccup.
 */
const PARALLEL_CONTENTION_FACTOR = 3;

/** The budget enforced in the mode this run is in. */
function budgetFor(scale: number): number {
	const calibrated = ANALYSIS_BUDGET_MS[scale] ?? Number.POSITIVE_INFINITY;
	return SCALE_MODE ? calibrated : calibrated * PARALLEL_CONTENTION_FACTOR;
}

/** Upserts per applyDelta: the index pass's own batch size, so the bench builds like production. */
const BATCH_SIZE = 500;

/** The injected clock: report assembly reads it, the measurement does not care. */
const FIXED_NOW = Date.parse('2026-12-13T12:00:00.000Z');

/** One indexed analysis state over `count` synthetic notes, built from batched upserts. */
function stateAt(count: number): AnalysisState {
	const fixture = generateSyntheticVault(count, 42);
	const state = createAnalysisState();
	const entries = [...fixture.edges.entries()];
	for (let start = 0; start < entries.length; start += BATCH_SIZE) {
		applyDelta(state, {
			upserts: entries.slice(start, start + BATCH_SIZE).map(([path, edges]) => ({ path, edges })),
			deletes: [],
		});
	}
	return state;
}

/** Median of a non-empty list. */
function median(values: readonly number[]): number {
	return [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? Number.POSITIVE_INFINITY;
}

describe('analysis scale', () => {
	for (const scale of SCALES) {
		it(
			`analyzes ${scale} notes under budget`,
			() => {
				const runs: number[] = [];
				for (let run = 0; run < 3; run += 1) {
					// Untimed setup: a fresh state defeats both caches, so the timed span
					// is a cold per-request pass, never a memoized hit.
					const state = stateAt(scale);
					const started = performance.now();
					const report = analyzeInState(state, { now: FIXED_NOW });
					runs.push(performance.now() - started);
					// The report cache is live for this state: a repeat returns the identical
					// object. Since every timed run built its own state, no timed call could
					// have been such a hit - and only one report is alive at a time (a 100k
					// report is large; retaining three would measure GC pressure).
					expect(analyzeInState(state, { now: FIXED_NOW })).toBe(report);
				}
				const measured = median(runs);
				const budget = budgetFor(scale);
				const message =
					`${scale} notes: analyze [${runs.map((ms) => ms.toFixed(1)).join(', ')}] ms, ` +
					`median ${measured.toFixed(1)} ms (budget ${budget})`;
				// The measured values are the gate's evidence: printed so a CI log shows
				// headroom, not just a pass (console is lint-restricted).
				process.stdout.write(`${message}\n`);
				expect(measured).toBeLessThan(budget);
			},
			(ANALYSIS_BUDGET_MS[scale] ?? 10_000) * 3 + 180_000,
		);
	}
});
