import { describe, expect, it } from 'vitest';
import { createGraphView, type GraphView } from '../../../src/core/detection/graphView';
import { assembleAnalysisReport, truncateByBudget } from '../../../src/core/analysis/report';
import type { AssembleAnalysisReportInput } from '../../../src/core/analysis/report';

/**
 * report.test.ts - the transport budget: one deterministic truncation rule
 * applied to every list, and one truncated flag per list.
 *
 * A per-note cap bounds one note, never the vault-wide total: these cases pin
 * the global row budget that actually bounds the payload (A8, Pitfall 6).
 */

/** The four note paths every fixture graph carries. */
const PATHS = ['a.md', 'b.md', 'c.md', 'd.md'] as const;

/** A graph of four isolated notes: enough rows to truncate, no edges to explain. */
function fourNoteGraph(): GraphView {
	return createGraphView({
		noteEdges: new Map(PATHS.map((path) => [path, []])),
		outAdjacency: new Map(),
		inAdjacency: new Map(),
	});
}

/** The shipped budget shape, restated locally so a partial override stays typed. */
const FULL_BUDGETS = {
	authorities: 200_000,
	centrality: 200_000,
	clustering: 200_000,
	cocitation: 200_000,
	mocSuggestions: 10_000,
	predictions: 200_000,
	similarities: 200_000,
	metrics: 100_000,
} as const;

/** The smallest report input that still exercises every list: four rows each where it can. */
function baseInput(): AssembleAnalysisReportInput {
	return {
		graph: fourNoteGraph(),
		communities: new Map(),
		rank: new Float64Array([0.9, 0.5, 0.25, 0.1]),
		authorities: [
			{ path: 'a.md', score: 1, rank: 1 },
			{ path: 'b.md', score: 0.75, rank: 2 },
			{ path: 'c.md', score: 0.5, rank: 3 },
			{ path: 'd.md', score: 0.25, rank: 4 },
		],
		method: 'power-iteration',
		centrality: {
			betweenness: new Float64Array([0.4, 0.3, 0.2, 0.1]),
			closeness: new Float64Array([0.1, 0.2, 0.3, 0.4]),
			method: 'exact',
		},
		triangles: { perNode: new Int32Array(4), total: 0, triples: 0 },
		clustering: { local: new Float64Array(4), globalCoefficient: 0 },
		cocitation: [],
		similarities: [],
		predictions: [],
		mocSuggestions: [],
		now: 1,
	};
}

describe('truncateByBudget', () => {
	const rankOf = (row: { score: number; path: string }): { score: number; path: string } => row;

	it('keeps every row when the list fits exactly', () => {
		const rows = [
			{ score: 3, path: 'a' },
			{ score: 2, path: 'b' },
			{ score: 1, path: 'c' },
		];
		expect(truncateByBudget(rows, 3, rankOf)).toEqual({ rows, truncated: false });
	});

	it('drops the lowest-ranked row and keeps the survivors in list order', () => {
		const rows = [
			{ score: 1, path: 'b' },
			{ score: 3, path: 'a' },
			{ score: 0, path: 'd' },
			{ score: 2, path: 'c' },
		];
		const result = truncateByBudget(rows, 3, rankOf);
		// d (score 0) is dropped; the survivors keep the order they arrived in.
		expect(result.rows.map((row) => row.path)).toEqual(['b', 'a', 'c']);
		expect(result.truncated).toBe(true);
	});

	it('breaks a score tie by path in code units', () => {
		const rows = [
			{ score: 1, path: 'b' },
			{ score: 1, path: 'a' },
		];
		expect(truncateByBudget(rows, 1, rankOf).rows).toEqual([{ score: 1, path: 'a' }]);
	});

	it('never flags an empty list as truncated', () => {
		expect(truncateByBudget([], 0, rankOf)).toEqual({ rows: [], truncated: false });
	});

	it('keeps nothing at budget 0 and flags only a non-empty list', () => {
		expect(truncateByBudget([{ score: 1, path: 'a' }], 0, rankOf)).toEqual({
			rows: [],
			truncated: true,
		});
		expect(truncateByBudget([], 0, rankOf)).toEqual({ rows: [], truncated: false });
	});
});

describe('assembleAnalysisReport transport budgets', () => {
	it('renumbers authorities so every rank matches its assembled position', () => {
		const input = {
			...baseInput(),
			// Rounded-score tie: the kernel emitted z first, the assembled order is a first.
			authorities: [
				{ path: 'z.md', score: 0.5, rank: 1 },
				{ path: 'a.md', score: 0.5, rank: 2 },
			],
		};
		const report = assembleAnalysisReport(input);
		expect(report.authorities.map((authority) => authority.path)).toEqual(['a.md', 'z.md']);
		expect(report.authorities.map((authority) => authority.rank)).toEqual([1, 2]);
	});

	it('flags every list, not just the ones it dropped rows from', () => {
		const report = assembleAnalysisReport(baseInput());
		expect(report.truncated).toEqual({
			authorities: false,
			centrality: false,
			clustering: false,
			cocitation: false,
			mocSuggestions: false,
			predictions: false,
			similarities: false,
			metrics: false,
		});
	});

	it('applies each list budget independently and flags what it dropped', () => {
		const input = { ...baseInput(), budgets: { ...FULL_BUDGETS, authorities: 3, metrics: 2 } };
		const report = assembleAnalysisReport(input);
		expect(report.authorities).toHaveLength(3);
		expect(report.metrics.map((record) => record.path)).toEqual(['a.md', 'b.md']);
		expect(report.truncated).toEqual({
			authorities: true,
			centrality: false,
			clustering: false,
			cocitation: false,
			mocSuggestions: false,
			predictions: false,
			similarities: false,
			metrics: true,
		});
	});

	it('keeps the highest-ranked rows, not the first ones', () => {
		const input = {
			...baseInput(),
			authorities: [
				{ path: 'd.md', score: 0.25, rank: 4 },
				{ path: 'a.md', score: 1, rank: 1 },
				{ path: 'c.md', score: 0.5, rank: 3 },
				{ path: 'b.md', score: 0.75, rank: 2 },
			],
			budgets: { ...FULL_BUDGETS, authorities: 2 },
		};
		const report = assembleAnalysisReport(input);
		expect(report.authorities.map((authority) => authority.path)).toEqual(['a.md', 'b.md']);
		expect(report.truncated).toMatchObject({ authorities: true });
	});
});
