import { describe, expect, it } from 'vitest';
import type { DetectorId, Finding } from '../../src/core/detection/types';
import {
	applyFilters,
	DEFAULT_DASHBOARD_FILTERS,
	DETECTOR_FILTER_OPTIONS,
	type DashboardFilters,
} from '../../src/ui/filters';

/** Every DetectorId value from the union in types.ts (15 ids). */
const ALL_DETECTOR_IDS: readonly DetectorId[] = [
	'orphan',
	'broken-link',
	'structural-gap',
	'missing-reciprocal',
	'cycle',
	'black-hole',
	'moc-saturation',
	'taxonomic-skip',
	'branching-violation',
	'semantic-incongruence',
	'bridge-note',
	'isolated-cluster',
	'structural-deviation',
	'canvas-black-hole',
	'tag-propagation',
];

let seq = 0;

function makeFinding(overrides: Partial<Finding> = {}): Finding {
	seq += 1;
	return {
		id: `finding-${seq}`,
		kind: 'orphan',
		confidence: 0.5,
		notes: ['notes/A.md'],
		explanation: 'Note has no incoming links',
		suggestion: { kind: 'reconnect-orphan', payload: {} },
		...overrides,
	};
}

function filters(overrides: Partial<DashboardFilters> = {}): DashboardFilters {
	return { ...DEFAULT_DASHBOARD_FILTERS, ...overrides };
}

describe('dashboard filters', () => {
	it('enumerates every detector id in code-unit order as the single select source', () => {
		expect(DETECTOR_FILTER_OPTIONS).toHaveLength(15);
		expect([...DETECTOR_FILTER_OPTIONS].sort()).toEqual([...DETECTOR_FILTER_OPTIONS]);
		expect(new Set(DETECTOR_FILTER_OPTIONS)).toEqual(new Set(ALL_DETECTOR_IDS));
	});

	it('reaches every detector id from the kind filter, including isolated-cluster, structural-deviation and broken-link', () => {
		const findings = ALL_DETECTOR_IDS.map((kind) => makeFinding({ id: `id-${kind}`, kind }));
		for (const kind of ALL_DETECTOR_IDS) {
			const result = applyFilters(findings, filters({ kind }));
			expect(result.map((finding) => finding.id)).toEqual([`id-${kind}`]);
		}
		for (const named of ['isolated-cluster', 'structural-deviation', 'broken-link'] as const) {
			expect(applyFilters(findings, filters({ kind: named })).map((f) => f.kind)).toEqual([named]);
		}
	});

	it('treats minConfidence as inclusive at the threshold', () => {
		const findings = [
			makeFinding({ id: 'below', confidence: 0.499 }),
			makeFinding({ id: 'at', confidence: 0.5 }),
			makeFinding({ id: 'above', confidence: 0.501 }),
		];
		expect(applyFilters(findings, filters({ minConfidence: 0.5 })).map((f) => f.id)).toEqual([
			'at',
			'above',
		]);
	});

	it('matches the query case-insensitively over notes, explanation and kind as literal text', () => {
		const findings = [
			makeFinding({ id: 'by-note', notes: ['Notes/Alpha.md'], explanation: 'plain words' }),
			makeFinding({ id: 'by-expl', notes: ['x.md'], explanation: 'Contains BETA inside' }),
			makeFinding({ id: 'by-kind', kind: 'cycle', notes: ['x.md'], explanation: 'plain words' }),
			makeFinding({ id: 'none', notes: ['x.md'], explanation: 'unrelated entry' }),
		];
		expect(applyFilters(findings, filters({ query: 'ALPHA' })).map((f) => f.id)).toEqual(['by-note']);
		expect(applyFilters(findings, filters({ query: 'beta' })).map((f) => f.id)).toEqual(['by-expl']);
		expect(applyFilters(findings, filters({ query: 'CYCLE' })).map((f) => f.id)).toEqual(['by-kind']);

		// Regex metacharacters are literal text, never a pattern.
		const literal = [
			makeFinding({ id: 'dots', explanation: 'file a.b here' }),
			makeFinding({ id: 'regexbait', explanation: 'file axb here' }),
			makeFinding({ id: 'star', explanation: 'pattern .* literal' }),
		];
		expect(applyFilters(literal, filters({ query: 'a.b' })).map((f) => f.id)).toEqual(['dots']);
		expect(applyFilters(literal, filters({ query: '.*' })).map((f) => f.id)).toEqual(['star']);
	});

	it('never mutates its input and preserves input order', () => {
		const findings = [
			makeFinding({ id: 'z-first', kind: 'cycle' }),
			makeFinding({ id: 'a-second', kind: 'orphan' }),
			makeFinding({ id: 'm-third', kind: 'cycle' }),
		];
		const snapshot = findings.map((finding) => ({ ...finding, notes: [...finding.notes] }));
		const result = applyFilters(findings, filters({ kind: 'cycle' }));
		expect(result.map((f) => f.id)).toEqual(['z-first', 'm-third']);
		expect(findings).toEqual(snapshot);
		expect(result).not.toBe(findings);
	});

	it('returns the input contents unchanged in a new array for empty findings and all-default filters', () => {
		expect(DEFAULT_DASHBOARD_FILTERS).toEqual({ query: '', kind: 'all', minConfidence: 0 });
		expect(applyFilters([], DEFAULT_DASHBOARD_FILTERS)).toEqual([]);

		const findings = [makeFinding({ id: 'one' }), makeFinding({ id: 'two' })];
		const result = applyFilters(findings, DEFAULT_DASHBOARD_FILTERS);
		expect(result).toEqual(findings);
		expect(result).not.toBe(findings);
	});
});
