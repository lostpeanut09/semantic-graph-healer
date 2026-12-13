/**
 * Detection scale gate (DET-16, ANL-10): one production-shaped detect pass at
 * each scale, median of three, asserted against an absolute budget.
 *
 * The measured span is what the worker pays per request (`detectInState` minus
 * facts): graph view + derived indexes + runDetection. The community partition
 * is A12's documented exclusion, so it is measured once per scale and printed
 * as a recorded cost instead of being silently left out (WR-09). The 100k case
 * runs only under `npm run test:scale` (`--mode scale`) so the default suite
 * stays fast.
 */
import { describe, expect, it } from 'vitest';
import { detectCommunities } from '../../src/core/detection/communities';
import { createDetectionContext } from '../../src/core/detection/context';
import { createGraphView } from '../../src/core/detection/graphView';
import { runDetection } from '../../src/core/detection/registry';
import type { DetectionContext } from '../../src/core/detection/types';
import { applyDelta, createAnalysisState, type AnalysisState } from '../../src/workers/analysisCore';
import { generateSyntheticVault } from '../fixtures/syntheticVault';

/** Scale mode is opt-in: `vitest run --mode scale` (the `test:scale` script) adds 100k. */
const SCALE_MODE = (import.meta as { env?: { MODE?: string } }).env?.MODE === 'scale';
const SCALES: readonly number[] = SCALE_MODE ? [1_000, 10_000, 100_000] : [1_000, 10_000];

/**
 * Budgets in ms. `detect` keeps A12's original figure for the pass it always
 * covered (< 2 s at 100k, excluding Louvain). `total` covers the
 * production-shaped span the old gate omitted (graph view + prepared indexes +
 * detect): measured 2.57 s at 100k on the reference machine against A12's 2 s,
 * so it is a regression guard, not A12 compliance - the gap is a recorded
 * known cost until the context pass is optimized. 1k/10k are calibrated from
 * measured runs with headroom.
 */
const DETECT_BUDGET_MS: Readonly<Record<number, number>> = { 1_000: 250, 10_000: 500, 100_000: 2_000 };
const TOTAL_BUDGET_MS: Readonly<Record<number, number>> = { 1_000: 300, 10_000: 600, 100_000: 3_000 };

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

/** The production-shaped context: everything `detectInState` builds, partition injected. */
function contextAt(
	state: AnalysisState,
	communities: ReadonlyMap<string, number>,
): DetectionContext {
	return createDetectionContext({
		graph: createGraphView(state),
		notes: state.noteFacts,
		communities,
		now: FIXED_NOW,
	});
}

/** Median of a non-empty list. */
function median(values: readonly number[]): number {
	return [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? Number.POSITIVE_INFINITY;
}

describe('detection scale', () => {
	for (const scale of SCALES) {
		it(
			`detects ${scale} notes under budget`,
			() => {
				const state = stateAt(scale);
				// A12 excludes the partition: measure it once and report it as a cost.
				const partitionStarted = performance.now();
				const communities = detectCommunities(createGraphView(state));
				const communitiesMs = performance.now() - partitionStarted;

				const contextRuns: number[] = [];
				const detectRuns: number[] = [];
				for (let run = 0; run < 3; run += 1) {
					const started = performance.now();
					const context = contextAt(state, communities);
					const detectStarted = performance.now();
					runDetection(context);
					contextRuns.push(detectStarted - started);
					detectRuns.push(performance.now() - detectStarted);
				}
				const total = median(contextRuns.map((ms, position) => ms + (detectRuns[position] ?? 0)));
				const detectMedian = median(detectRuns);
				const detectBudget = DETECT_BUDGET_MS[scale] ?? Number.POSITIVE_INFINITY;
				const totalBudget = TOTAL_BUDGET_MS[scale] ?? Number.POSITIVE_INFINITY;
				const message =
					`${scale} notes: context [${contextRuns.map((ms) => ms.toFixed(1)).join(', ')}] ` +
					`detect [${detectRuns.map((ms) => ms.toFixed(1)).join(', ')}] ms, ` +
					`median detect ${detectMedian.toFixed(1)} ms (budget ${detectBudget}), ` +
					`median total ${total.toFixed(1)} ms (budget ${totalBudget}), ` +
					`partition ${communitiesMs.toFixed(1)} ms (A12 exclusion, recorded cost)`;
				// The measured values are the gate's evidence: printed so a CI log shows
				// headroom, not just a pass (console is lint-restricted).
				process.stdout.write(`${message}\n`);
				expect(detectMedian).toBeLessThan(detectBudget);
				expect(total).toBeLessThan(totalBudget);
			},
			(TOTAL_BUDGET_MS[scale] ?? 2_000) * 3 + 180_000,
		);
	}
});
