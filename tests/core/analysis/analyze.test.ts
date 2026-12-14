import { describe, expect, it } from 'vitest';
import { DEFAULT_ANALYSIS_CONSTANTS } from '../../../src/core/analysis/constants';
import { resolveAnalysisOptions } from '../../../src/core/analysis/types';
import { densityBandFor, densityRatioOf } from '../../../src/core/detection/health';
import type { TypedEdge } from '../../../src/model/graph';
import {
	analyzeInState,
	applyDelta,
	createAnalysisState,
	type AnalysisState,
} from '../../../src/workers/analysisCore';

/**
 * analyze.test.ts - the analysis pass assembled end to end: one deterministic
 * report with the Phase 05 density band and the PageRank authority cut, the
 * dense degree fallback, and the option resolver that bounds every payload
 * value.
 */

/** An adapter-shaped resolved edge with every field defaulted. */
function edge(source: string, target: string, extra: Partial<TypedEdge> = {}): TypedEdge {
	return {
		source,
		target,
		kind: 'explicit',
		confidence: 1,
		linktext: target,
		provenance: 'body',
		resolved: true,
		...extra,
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

describe('analyzeInState', () => {
	it('chains a three-note graph into one deterministic report', () => {
		const state = stateWith([
			['a.md', [edge('a.md', 'b.md')]],
			['b.md', [edge('b.md', 'c.md')]],
			['c.md', []],
		]);

		const report = analyzeInState(state, { now: 42 });

		expect(report.summary.notes).toBe(3);
		expect(report.summary.densityBand).toBe(densityBandFor(densityRatioOf(3, 2)).id);
		// ceil(0.05 * 3) = 1: the same top-share cut serves both rank methods.
		expect(report.authorities).toHaveLength(1);
		expect(report.summary.generatedAt).toBe(42);
		expect(report.metrics).toHaveLength(3);
	});

	it('records the degree fallback on a dense graph with finite authority scores', () => {
		// A complete graph: every ordered pair, so the density ratio is exactly 1.
		const paths = ['a.md', 'b.md', 'c.md', 'd.md'];
		const state = stateWith(
			paths.map(
				(path) =>
					[
						path,
						paths.filter((other) => other !== path).map((other) => edge(path, other)),
					] as const,
			),
		);

		const report = analyzeInState(state, { now: 1 });

		expect(report.summary.pageRankMethod).toBe('degree-fallback');
		expect(report.authorities.length).toBeGreaterThan(0);
		for (const authority of report.authorities) expect(Number.isFinite(authority.score)).toBe(true);
	});

	it('returns deep-equal reports when called twice on the same state', () => {
		const state = stateWith([
			['a.md', [edge('a.md', 'b.md')]],
			['b.md', [edge('b.md', 'c.md')]],
			['c.md', [edge('c.md', 'a.md')]],
		]);

		expect(analyzeInState(state, { now: 7 })).toStrictEqual(analyzeInState(state, { now: 7 }));
	});

	it('reports zero clustering and no co-citation on an empty vault', () => {
		const report = analyzeInState(createAnalysisState(), { now: 1 });

		expect(report.summary.clusteringGlobal).toBe(0);
		expect(report.clustering).toEqual([]);
		expect(report.cocitation).toEqual([]);
		expect(report.similarities).toEqual([]);
	});

	it('records capped Jaccard partners in path order without listing the note itself', () => {
		const state = stateWith([
			['u.md', [edge('u.md', 'a.md'), edge('u.md', 'b.md')]],
			['a.md', [edge('a.md', 'x.md'), edge('a.md', 'y.md')]],
			['b.md', [edge('b.md', 'x.md')]],
			['x.md', []],
			['y.md', []],
		]);

		const report = analyzeInState(state, { now: 1 });
		const u = report.similarities.find((record) => record.path === 'u.md')!;

		// N(u) = {a, b}; N(x) = {a, b} so J = 1, N(y) = {a} so J = 1/2.
		expect(u.partners).toEqual([
			{ path: 'x.md', score: 1 },
			{ path: 'y.md', score: 0.5 },
		]);
		for (const record of report.similarities) {
			expect(record.partners.some((partner) => partner.path === record.path)).toBe(false);
		}
		const paths = report.similarities.map((record) => record.path);
		expect(paths).toEqual([...paths].sort());
	});
});

describe('resolveAnalysisOptions', () => {
	it('clamps every numeric option into its documented range', () => {
		const resolved = resolveAnalysisOptions({
			pageRankDamping: 2,
			pageRankMaxIterations: -5,
			now: 3,
		});

		expect(resolved.pageRankDamping).toBe(1);
		expect(resolved.pageRankMaxIterations).toBe(1);
		expect(resolved.now).toBe(3);
	});

	it('falls back to the injected constants for absent options', () => {
		const resolved = resolveAnalysisOptions(undefined);

		expect(resolved.pageRankDamping).toBe(DEFAULT_ANALYSIS_CONSTANTS.pageRank.damping);
		expect(resolved.pageRankMaxIterations).toBe(DEFAULT_ANALYSIS_CONSTANTS.pageRank.maxIterations);
	});
});
