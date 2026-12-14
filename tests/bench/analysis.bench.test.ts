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
 * regression could never fail. The identity assertions below prove each timed
 * run returned a distinct report, i.e. the timed path is not a cache hit.
 */
import { describe, expect, it } from 'vitest';
import type { AnalysisReport } from '../../src/core/analysis/types';
import { analyzeInState, applyDelta, createAnalysisState, type AnalysisState } from '../../src/workers/analysisCore';
import { generateSyntheticVault } from '../fixtures/syntheticVault';

/** Scale mode is opt-in: `vitest run --mode scale` (the `test:scale` script) adds 100k. */
const SCALE_MODE = (import.meta as { env?: { MODE?: string } }).env?.MODE === 'scale';
const SCALES: readonly number[] = SCALE_MODE ? [1_000, 10_000, 100_000] : [1_000, 10_000];

/**
 * Budgets in ms, calibrated from measured runs on the reference machine
 * (2026-12-14) with 1.5x headroom over the median, rounded to the nearest
 * 100 ms. Measured medians: 1k 416.2 ms, 10k 4263.6 ms; the 100k figure is
 * still the A1 starting point (10 s) and is calibrated by the scale run. A red
 * bench prints its three runs beside the budget so the overrun is named, never
 * silent.
 */
const ANALYSIS_BUDGET_MS: Readonly<Record<number, number>> = {
	1_000: 600,
	10_000: 6_400,
	100_000: 10_000,
};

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
				const reports: AnalysisReport[] = [];
				for (let run = 0; run < 3; run += 1) {
					// Untimed setup: a fresh state defeats both caches, so the timed span
					// is a cold per-request pass, never a memoized hit.
					const state = stateAt(scale);
					const started = performance.now();
					reports.push(analyzeInState(state, { now: FIXED_NOW }));
					runs.push(performance.now() - started);
				}
				// A memoized hit returns the identical object; three fresh states must
				// yield three distinct reports. If this fails the bench is measuring O(1).
				for (let position = 1; position < reports.length; position += 1) {
					expect(reports[position]).not.toBe(reports[position - 1]);
				}
				const measured = median(runs);
				const budget = ANALYSIS_BUDGET_MS[scale] ?? Number.POSITIVE_INFINITY;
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
