import { describe, expect, it } from 'vitest';
import type { MocSuggestion } from '../../src/core/analysis/moc';
import type { AnalysisReport } from '../../src/core/analysis/types';
import type { DetectionReport, Finding } from '../../src/core/detection/types';
import type { BatchReport } from '../../src/core/repair/repairPlan';
import { ANALYSIS_REPORT_EVENT, DETECTION_REPORT_EVENT } from '../../src/services/detectionService';
import {
	BATCH_PROGRESS_EVENT,
	REPAIR_REPORT_EVENT,
	type BatchProgressDetail,
} from '../../src/services/repairService';
import { DashboardStore } from '../../src/ui/dashboardStore.svelte';
import { DEFAULT_DASHBOARD_FILTERS } from '../../src/ui/filters';

/**
 * The expanded store contract: raw findings in by reference, derived filtered
 * slices out, session-only filter state, selection as a reassigned set, and
 * the repair/batch event surfaces - all disposed together.
 */

let seq = 0;

function makeFinding(overrides: Partial<Finding> = {}): Finding {
	seq += 1;
	return {
		id: `finding-${seq}`,
		kind: 'orphan',
		confidence: 0.87,
		notes: ['notes/A.md'],
		explanation: 'Note has no incoming links',
		suggestion: { kind: 'reconnect-orphan', payload: { note: 'notes/A.md' } },
		...overrides,
	};
}

function makeReport(findings: readonly Finding[]): DetectionReport {
	return {
		findings,
		health: {
			connectivity: 0.87,
			linkIntegrity: 0.92,
			structure: 0.75,
			freshness: 1,
			densityBand: 'sparse',
		},
		metrics: [],
		summary: {
			notes: 3,
			edges: 2,
			unresolved: 0,
			maxInDegree: 1,
			maxOutDegree: 1,
			communityCount: 1,
			density: 0.5,
			densityBand: 'sparse',
		},
		canvas: { canvases: 0, parsed: 0, skipped: [], danglingEdges: 0, findings: [] },
		generatedAt: 1,
		graph: { nodes: 3, edges: 2, unresolved: 0 },
		factCoverage: { notesWithFacts: 3, totalNotes: 3 },
		detectorErrors: [],
	};
}

function makeAnalysisReport(overrides: Partial<AnalysisReport> = {}): AnalysisReport {
	return {
		summary: {
			notes: 3,
			edges: 2,
			density: 0.5,
			densityBand: 'sparse',
			authorityCount: 1,
			pageRankMethod: 'power-iteration',
			betweennessMethod: 'exact',
			clusteringGlobal: 0.1,
			generatedAt: 1,
		},
		authorities: [],
		metrics: [],
		centrality: [],
		clustering: [],
		cocitation: [],
		similarities: [],
		predictions: [],
		mocSuggestions: [],
		truncated: {},
		...overrides,
	};
}

/** One MOC suggestion; overrides replace whole fields, payload included when given. */
function makeMoc(overrides: Partial<MocSuggestion> = {}): MocSuggestion {
	return {
		community: 1,
		members: ['notes/A.md', 'notes/B.md'],
		totalMembers: 2,
		suggestedTitle: 'MOC - Notes',
		score: 0.5,
		suggestion: {
			kind: 'create-moc',
			payload: {
				community: 1,
				title: 'MOC - Notes',
				members: ['notes/A.md', 'notes/B.md'],
			},
		},
		...overrides,
	};
}

interface Harness {
	reports: EventTarget;
	store: DashboardStore;
	dispatch(report: DetectionReport): void;
}

function createHarness(
	seed: DetectionReport | null = null,
	isIgnored?: (a: string, b: string) => boolean,
): Harness {
	const reports = new EventTarget();
	let lastReport = seed;
	const store = new DashboardStore({
		reports,
		getLastReport: () => lastReport,
		...(isIgnored === undefined ? {} : { isIgnored }),
	});
	return {
		reports,
		store,
		dispatch(report) {
			lastReport = report;
			reports.dispatchEvent(new CustomEvent(DETECTION_REPORT_EVENT, { detail: report }));
		},
	};
}

describe('dashboard store expansion', () => {
	it('recomputes the derived slice per single-property filter mutation while the raw findings reference stays identical', () => {
		const findings = [
			makeFinding({ id: 'a', kind: 'orphan', confidence: 0.9, explanation: 'alpha note' }),
			makeFinding({ id: 'b', kind: 'cycle', confidence: 0.9, explanation: 'alpha loop' }),
			makeFinding({ id: 'c', kind: 'orphan', confidence: 0.4, explanation: 'beta note' }),
			makeFinding({ id: 'd', kind: 'orphan', confidence: 0.95, explanation: 'alpha other' }),
		];
		const harness = createHarness();
		harness.dispatch(makeReport(findings));
		expect(harness.store.filteredFindings.map((f) => f.id)).toEqual(['a', 'b', 'c', 'd']);
		expect(harness.store.findings).toBe(findings);

		harness.store.setFilters({ kind: 'orphan' });
		expect(harness.store.filteredFindings.map((f) => f.id)).toEqual(['a', 'c', 'd']);
		expect(harness.store.findings).toBe(findings);

		harness.store.setFilters({ query: 'alpha' });
		expect(harness.store.filteredFindings.map((f) => f.id)).toEqual(['a', 'd']);
		expect(harness.store.findings).toBe(findings);

		harness.store.setFilters({ minConfidence: 0.92 });
		expect(harness.store.filteredFindings.map((f) => f.id)).toEqual(['d']);
		expect(harness.store.findings).toBe(findings);
	});

	it('starts a second store at the default filters (session-only: no persistence anywhere)', () => {
		const first = createHarness();
		first.dispatch(makeReport([makeFinding({ id: 'one' })]));
		first.store.setFilters({ kind: 'cycle', query: 'loop', minConfidence: 0.9 });
		expect(first.store.filters).toEqual({ query: 'loop', kind: 'cycle', minConfidence: 0.9 });

		const second = createHarness();
		expect(second.store.filters).toEqual(DEFAULT_DASHBOARD_FILTERS);
		second.store.dispose();
	});

	it('resetFilters restores defaults and bumps the version so slices recompute', () => {
		const harness = createHarness();
		harness.dispatch(
			makeReport([
				makeFinding({ id: 'keep', kind: 'orphan' }),
				makeFinding({ id: 'drop', kind: 'cycle' }),
			]),
		);
		harness.store.setFilters({ kind: 'cycle' });
		expect(harness.store.filteredFindings.map((f) => f.id)).toEqual(['drop']);

		const before = harness.store.version;
		harness.store.resetFilters();
		expect(harness.store.filters).toEqual(DEFAULT_DASHBOARD_FILTERS);
		expect(harness.store.version).toBe(before + 1);
		expect(harness.store.filteredFindings.map((f) => f.id)).toEqual(['keep', 'drop']);
	});

	it('toggleSelection reassigns a new set each time and stores finding ids only', () => {
		const harness = createHarness();
		const empty = harness.store.selectedIds;
		harness.store.toggleSelection('finding-a');
		const one = harness.store.selectedIds;
		expect(one).not.toBe(empty);
		expect([...empty]).toEqual([]);
		expect([...one]).toEqual(['finding-a']);

		harness.store.toggleSelection('finding-b');
		expect([...harness.store.selectedIds].sort()).toEqual(['finding-a', 'finding-b']);
		expect([...one]).toEqual(['finding-a']);

		harness.store.toggleSelection('finding-a');
		expect([...harness.store.selectedIds]).toEqual(['finding-b']);
	});

	it('surfaces repair-report and batch-progress events and unsubscribes from all three on dispose', () => {
		const harness = createHarness();
		const repairReport: BatchReport = {
			batchId: 'batch-1',
			state: 'applied',
			files: [{ path: 'notes/A.md', outcome: 'written' }],
		};
		const progress: BatchProgressDetail = {
			batchId: 'batch-1',
			planId: 'plan-1',
			phase: 'written',
			path: 'notes/A.md',
			state: 'applied',
		};
		harness.reports.dispatchEvent(new CustomEvent(REPAIR_REPORT_EVENT, { detail: repairReport }));
		harness.reports.dispatchEvent(new CustomEvent(BATCH_PROGRESS_EVENT, { detail: progress }));
		expect(harness.store.lastRepairReport).toBe(repairReport);
		expect(harness.store.batchProgress).toBe(progress);

		harness.store.dispose();
		harness.dispatch(makeReport([makeFinding({ id: 'after-dispose' })]));
		harness.reports.dispatchEvent(
			new CustomEvent(REPAIR_REPORT_EVENT, {
				detail: { batchId: 'batch-2', state: 'partial', files: [] },
			}),
		);
		harness.reports.dispatchEvent(
			new CustomEvent(BATCH_PROGRESS_EVENT, {
				detail: { batchId: 'batch-2', planId: 'plan-2', phase: 'finished' },
			}),
		);
		expect(harness.store.findings).toEqual([]);
		expect(harness.store.lastRepairReport).toBe(repairReport);
		expect(harness.store.batchProgress).toBe(progress);
	});

	it('derives a 10000-finding report by count assertion only, raw field still the dispatched array', () => {
		const findings: Finding[] = [];
		for (let index = 0; index < 10000; index += 1) {
			findings.push(
				makeFinding({
					id: `bulk-${index}`,
					kind: index % 2 === 0 ? 'orphan' : 'cycle',
					confidence: index % 2 === 0 ? 0.9 : 0.3,
				}),
			);
		}
		const harness = createHarness();
		harness.dispatch(makeReport(findings));
		harness.store.setFilters({ kind: 'orphan', minConfidence: 0.5 });
		expect(harness.store.filteredFindings).toHaveLength(5000);
		expect(harness.store.findings).toBe(findings);
	});

	it('applies an analysis report by reference and bumps the version', () => {
		const reports = new EventTarget();
		const store = new DashboardStore({ reports, getLastReport: () => null });
		const report = makeAnalysisReport();
		const before = store.version;

		reports.dispatchEvent(new CustomEvent(ANALYSIS_REPORT_EVENT, { detail: report }));

		// Same object the event carried: the store never clones or proxies it.
		expect(store.analysisReport).toBe(report);
		expect(store.version).toBe(before + 1);
	});

	it('seeds a late store from getLastAnalysisReport and starts null without the accessor', () => {
		const reports = new EventTarget();
		const report = makeAnalysisReport();
		const seeded = new DashboardStore({
			reports,
			getLastReport: () => null,
			getLastAnalysisReport: () => report,
		});
		expect(seeded.analysisReport).toBe(report);

		const unseeded = new DashboardStore({ reports, getLastReport: () => null });
		expect(unseeded.analysisReport).toBeNull();
	});

	it('dispose stops analysis events from being applied', () => {
		const reports = new EventTarget();
		const store = new DashboardStore({ reports, getLastReport: () => null });
		store.dispose();
		const version = store.version;

		reports.dispatchEvent(new CustomEvent(ANALYSIS_REPORT_EVENT, { detail: makeAnalysisReport() }));

		expect(store.analysisReport).toBeNull();
		expect(store.version).toBe(version);
	});

	it('exposes the analysis report MOC suggestions by reference and a later report replaces them', () => {
		const reports = new EventTarget();
		const store = new DashboardStore({ reports, getLastReport: () => null });
		const first = makeAnalysisReport({ mocSuggestions: [makeMoc({ community: 1 })] });

		reports.dispatchEvent(new CustomEvent(ANALYSIS_REPORT_EVENT, { detail: first }));
		expect(store.mocSuggestions).toBe(first.mocSuggestions);

		const second = makeAnalysisReport({ mocSuggestions: [makeMoc({ community: 2 })] });
		reports.dispatchEvent(new CustomEvent(ANALYSIS_REPORT_EVENT, { detail: second }));
		expect(store.mocSuggestions).toBe(second.mocSuggestions);
		expect(store.mocSuggestions).not.toBe(first.mocSuggestions);
	});

	it('returns one shared empty MOC list before any analysis report', () => {
		const reports = new EventTarget();
		const store = new DashboardStore({ reports, getLastReport: () => null });
		const empty = store.mocSuggestions;

		expect(empty).toEqual([]);
		// Same identity on every access: never a fresh array per render.
		expect(store.mocSuggestions).toBe(empty);
	});

	it('hides a finding whose note pair is ignored and restores it when the ignore event fires after the matcher stops matching', () => {
		const ignored = new Set<string>();
		const harness = createHarness(null, (a, b) => ignored.has(`${a}|${b}`));
		const hidden = makeFinding({ id: 'hidden', notes: ['notes/A.md', 'notes/B.md'] });
		const kept = makeFinding({ id: 'kept', notes: ['notes/C.md', 'notes/D.md'] });
		harness.dispatch(makeReport([hidden, kept]));
		expect(harness.store.filteredFindings.map((f) => f.id)).toEqual(['hidden', 'kept']);

		ignored.add('notes/A.md|notes/B.md');
		harness.reports.dispatchEvent(new CustomEvent('sgh:ignore-list-changed'));
		expect(harness.store.filteredFindings.map((f) => f.id)).toEqual(['kept']);

		ignored.delete('notes/A.md|notes/B.md');
		harness.reports.dispatchEvent(new CustomEvent('sgh:ignore-list-changed'));
		expect(harness.store.filteredFindings.map((f) => f.id)).toEqual(['hidden', 'kept']);
		// The raw findings stay the dispatched array: only the derived slice is filtered.
		expect(harness.store.findings).toHaveLength(2);
	});

	it('keeps no stale memo: a filter change recomputes while the ignore state stays, and an ignore event recomputes while filters stay', () => {
		const ignored = new Set<string>();
		const harness = createHarness(null, (a, b) => ignored.has(`${a}|${b}`));
		const orphan = makeFinding({
			id: 'orphan',
			kind: 'orphan',
			confidence: 0.9,
			notes: ['n/A.md', 'n/B.md'],
		});
		const cycle = makeFinding({
			id: 'cycle',
			kind: 'cycle',
			confidence: 0.4,
			notes: ['n/C.md', 'n/D.md'],
		});
		harness.dispatch(makeReport([orphan, cycle]));

		ignored.add('n/A.md|n/B.md');
		harness.store.setFilters({ kind: 'orphan' });
		expect(harness.store.filteredFindings.map((f) => f.id)).toEqual([]);

		ignored.delete('n/A.md|n/B.md');
		harness.reports.dispatchEvent(new CustomEvent('sgh:ignore-list-changed'));
		expect(harness.store.filteredFindings.map((f) => f.id)).toEqual(['orphan']);

		harness.store.setFilters({ minConfidence: 0.95 });
		expect(harness.store.filteredFindings.map((f) => f.id)).toEqual([]);
	});
});
