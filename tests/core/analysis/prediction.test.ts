import { describe, expect, it } from 'vitest';
import {
	blendCandidates,
	normalizeMinMax,
	type PredictionCandidate,
} from '../../../src/core/analysis/prediction';
import type { RankingLookup } from '../../../src/core/analysis/ranking';
import type { TypedEdge } from '../../../src/model/graph';
import { analyzeInState, applyDelta, createAnalysisState, type AnalysisState } from '../../../src/workers/analysisCore';

/**
 * prediction.test.ts - the normalized blend: per-list min-max per component,
 * the fixed 0.35/0.35/0.30 weights, every component kept on the row, and
 * rankCandidates as the only order.
 */

/** A lookup whose components default to zero, overridden per test. */
function lookup(overrides: Partial<RankingLookup> = {}): RankingLookup {
	return {
		folderDepthScore: () => 0,
		centralityScore: () => 0,
		...overrides,
	};
}

/** One raw candidate row before the blend. */
function raw(
	path: string,
	jaccard: number,
	adamicAdar: number,
	resourceAllocation: number,
): Omit<PredictionCandidate, 'blended'> {
	return { path, jaccard, adamicAdar, resourceAllocation };
}

/** Rows re-keyed by path so a comparison never depends on the emitted order. */
function byPath(rows: readonly PredictionCandidate[]): Map<string, PredictionCandidate> {
	return new Map(rows.map((row) => [row.path, row]));
}

describe('normalizeMinMax', () => {
	it('maps the minimum to 0 and the maximum to 1', () => {
		expect(normalizeMinMax([0, 10])).toEqual([0, 1]);
		expect(normalizeMinMax([5, 7, 9])).toEqual([0, 0.5, 1]);
	});

	it('returns all zeros for a flat list instead of dividing by zero', () => {
		const normalized = normalizeMinMax([3, 3, 3]);
		expect(normalized).toEqual([0, 0, 0]);
		expect(normalized.every(Number.isFinite)).toBe(true);
	});

	it('returns an empty list for empty input', () => {
		expect(normalizeMinMax([])).toEqual([]);
	});

	it('coerces a non-finite value instead of leaking a NaN', () => {
		expect(normalizeMinMax([Number.NaN, 0, 2])).toEqual([0, 0, 1]);
	});
});

describe('blendCandidates', () => {
	it('is exactly 0.35 J + 0.35 AA + 0.30 RA over the normalized components', () => {
		const rows = byPath(
			blendCandidates(
				[raw('a.md', 0, 0, 0), raw('b.md', 10, 0, 10), raw('c.md', 10, 10, 0)],
				lookup(),
			),
		);
		expect(rows.get('a.md')!.blended).toBeCloseTo(0, 9);
		expect(rows.get('b.md')!.blended).toBeCloseTo(0.35 + 0.3, 9);
		expect(rows.get('c.md')!.blended).toBeCloseTo(0.35 + 0.35, 9);
	});

	it('keeps the raw components on every row and stays finite for a single candidate', () => {
		const [row] = blendCandidates([raw('only.md', 2, 3, 4)], lookup());
		expect(row).toMatchObject({
			path: 'only.md',
			jaccard: 2,
			adamicAdar: 3,
			resourceAllocation: 4,
		});
		expect(Number.isFinite(row!.blended)).toBe(true);
	});

	it('does not depend on the input row order', () => {
		const rows = [raw('a.md', 0, 0, 0), raw('b.md', 10, 0, 10), raw('c.md', 10, 10, 0)];
		const forward = blendCandidates(rows, lookup());
		const backward = blendCandidates([...rows].reverse(), lookup());
		expect(byPath(backward)).toEqual(byPath(forward));
	});

	it('orders rows through rankCandidates, not by the blend alone', () => {
		const rows = [raw('a.md', 10, 0, 0), raw('b.md', 0, 0, 0)];
		// a blends to 0.35, b to 0: the blend alone would keep a first.
		expect(blendCandidates(rows, lookup()).map((row) => row.path)).toEqual(['a.md', 'b.md']);
		const boosted = blendCandidates(
			rows,
			lookup({ centralityScore: (path) => (path === 'b.md' ? 1 : 0) }),
		);
		expect(boosted.map((row) => row.path)).toEqual(['b.md', 'a.md']);
	});
});

/** An adapter-shaped resolved edge with every field defaulted. */
function edge(source: string, target: string): TypedEdge {
	return {
		source,
		target,
		kind: 'explicit',
		confidence: 1,
		linktext: target,
		provenance: 'body',
		resolved: true,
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

describe('prediction records', () => {
	it('caps a note at 100 candidates in rankCandidates order', () => {
		const targets = Array.from({ length: 150 }, (_, i) => `t${String(i).padStart(3, '0')}.md`);
		// The first 50 targets are reached through both neighbours (blend 1), the
		// rest through one (a lower, equal blend): (blended desc, path asc) keeps
		// t000..t099 once the list is capped.
		const shared = targets.slice(0, 50);
		const entries: (readonly [string, readonly TypedEdge[]])[] = [
			['u.md', [edge('u.md', 'a.md'), edge('u.md', 'b.md')]],
			['a.md', targets.map((target) => edge('a.md', target))],
			['b.md', shared.map((target) => edge('b.md', target))],
			...targets.map((target) => [target, []] as const),
		];

		const report = analyzeInState(stateWith(entries), { now: 1 });
		const u = report.predictions.find((record) => record.path === 'u.md')!;

		expect(u.candidates).toHaveLength(100);
		expect(u.candidates.map((candidate) => candidate.path)).toEqual(targets.slice(0, 100));
	});

	it('rounds every emitted component and blend and sorts records by path', () => {
		const state = stateWith([
			['u.md', [edge('u.md', 'a.md'), edge('u.md', 'b.md')]],
			['a.md', [edge('a.md', 'x.md'), edge('a.md', 'y.md')]],
			['b.md', [edge('b.md', 'x.md')]],
			['x.md', []],
			['y.md', []],
			['isolated.md', []],
		]);

		const report = analyzeInState(state, { now: 1 });
		expect(report.predictions.length).toBeGreaterThan(0);
		for (const record of report.predictions) {
			for (const candidate of record.candidates) {
				for (const value of [
					candidate.jaccard,
					candidate.adamicAdar,
					candidate.resourceAllocation,
					candidate.blended,
				]) {
					expect(Number(value.toFixed(3))).toBe(value);
				}
			}
		}
		const paths = report.predictions.map((record) => record.path);
		expect(paths).toEqual([...paths].sort());
		// No candidates, no row: an isolated note never appears.
		expect(paths).not.toContain('isolated.md');
	});
});
