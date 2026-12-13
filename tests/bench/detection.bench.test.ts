/**
 * Detection scale gate (DET-16, ANL-10): one full detect pass over the
 * synthetic vault at each scale, median of three, asserted against an absolute
 * budget. Context creation (graph view, derived indexes, communities) builds
 * once per scale and is not measured: the budget covers runDetection, exactly
 * what 05-RESEARCH A12 promises at 100k. The 100k case runs only under
 * `npm run test:scale` (`--mode scale`) so the default suite stays fast.
 */
import { describe, expect, it } from 'vitest';
import { createDetectionContext } from '../../src/core/detection/context';
import { createGraphView } from '../../src/core/detection/graphView';
import { runDetection } from '../../src/core/detection/registry';
import type { DetectionContext } from '../../src/core/detection/types';
import { applyDelta, createAnalysisState } from '../../src/workers/analysisCore';
import { generateSyntheticVault } from '../fixtures/syntheticVault';

/** Scale mode is opt-in: `vitest run --mode scale` (the `test:scale` script) adds 100k. */
const SCALE_MODE = (import.meta as { env?: { MODE?: string } }).env?.MODE === 'scale';
const SCALES: readonly number[] = SCALE_MODE ? [1_000, 10_000, 100_000] : [1_000, 10_000];

/**
 * Absolute budgets in ms. 100k is 05-RESEARCH Assumption A12 (< 2 s in the
 * worker, excluding Louvain); the 1k/10k budgets are calibrated from the first
 * measured run with headroom and recorded in the plan SUMMARY.
 */
const BUDGET_MS: Readonly<Record<number, number>> = { 1_000: 250, 10_000: 500, 100_000: 2_000 };

/** Upserts per applyDelta: the index pass's own batch size, so the bench builds like production. */
const BATCH_SIZE = 500;

/** The injected clock: report assembly reads it, the measurement does not care. */
const FIXED_NOW = Date.parse('2026-12-13T12:00:00.000Z');

/** One detection context over `count` synthetic notes, built from batched upserts. */
function contextAt(count: number): DetectionContext {
	const fixture = generateSyntheticVault(count, 42);
	const state = createAnalysisState();
	const entries = [...fixture.edges.entries()];
	for (let start = 0; start < entries.length; start += BATCH_SIZE) {
		applyDelta(state, {
			upserts: entries.slice(start, start + BATCH_SIZE).map(([path, edges]) => ({ path, edges })),
			deletes: [],
		});
	}
	return createDetectionContext({
		graph: createGraphView(state),
		notes: state.noteFacts,
		now: FIXED_NOW,
	});
}

describe('detection scale', () => {
	for (const scale of SCALES) {
		it(
			`detects ${scale} notes under budget`,
			() => {
				const context = contextAt(scale);
				const runs: number[] = [];
				for (let run = 0; run < 3; run += 1) {
					const started = performance.now();
					runDetection(context);
					runs.push(performance.now() - started);
				}
				const median = [...runs].sort((a, b) => a - b)[1] ?? Number.POSITIVE_INFINITY;
				const budget = BUDGET_MS[scale] ?? Number.POSITIVE_INFINITY;
				const message = `${scale} notes: runs [${runs
					.map((ms) => ms.toFixed(1))
					.join(', ')}] ms, median ${median.toFixed(1)} ms, budget ${budget} ms`;
				// The measured values are the gate's evidence: printed so a CI log shows
				// headroom, not just a pass (console is lint-restricted).
				process.stdout.write(`${message}\n`);
				expect(median).toBeLessThan(budget);
			},
			(BUDGET_MS[scale] ?? 2_000) * 3 + 120_000,
		);
	}
});
