import { flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DetectionReport, Finding } from '../../src/core/detection/types';
import { DETECTION_REPORT_EVENT } from '../../src/services/detectionService';
import Dashboard from '../../src/ui/Dashboard.svelte';
import { DashboardStore } from '../../src/ui/dashboardStore.svelte';

/**
 * The dashboard tracer path: a real detection report event feeds the store,
 * the store feeds mounted rows, and a row action reaches only the injected
 * repair callback (never a vault write - the token flow lives in main).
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

interface Harness {
	container: HTMLElement;
	reports: EventTarget;
	store: DashboardStore;
	onRepair: ReturnType<typeof vi.fn<(finding: Finding) => void>>;
	component: ReturnType<typeof mount>;
	setLastReport(report: DetectionReport | null): void;
	dispatch(report: DetectionReport): void;
	unmountComponent(): void;
}

const mounted: Harness[] = [];

function createHarness(seed: DetectionReport | null = null): Harness {
	const container = createDiv();
	document.body.appendChild(container);
	const reports = new EventTarget();
	let lastReport = seed;
	const store = new DashboardStore({
		reports,
		getLastReport: () => lastReport,
	});
	const onRepair = vi.fn<(finding: Finding) => void>();
	const component = mount(Dashboard, {
		target: container,
		props: { store, onRepair },
	});
	const harness: Harness = {
		container,
		reports,
		store,
		onRepair,
		component,
		setLastReport(report) {
			lastReport = report;
		},
		dispatch(report) {
			lastReport = report;
			reports.dispatchEvent(new CustomEvent(DETECTION_REPORT_EVENT, { detail: report }));
			flushSync();
		},
		unmountComponent() {
			flushSync(() => {
				void unmount(component);
			});
		},
	};
	mounted.push(harness);
	return harness;
}

afterEach(() => {
	for (const harness of mounted.splice(0)) {
		harness.store.dispose();
		harness.container.remove();
	}
});

describe('dashboard tracer', () => {
	it('renders one row per finding with kind, percent confidence, explanation and notes; a second report re-renders without remounting', () => {
		const first = makeFinding({ id: 'keep-me' });
		const second = makeFinding({
			id: 'drop-me',
			kind: 'broken-link',
			confidence: 0.5,
			notes: ['notes/B.md'],
			explanation: 'Link target is missing',
		});
		const harness = createHarness();
		harness.dispatch(makeReport([first, second]));

		const rows = () => Array.from(harness.container.querySelectorAll('.sgh-finding-row'));
		expect(rows()).toHaveLength(2);
		const text = harness.container.textContent ?? '';
		expect(text).toContain('orphan');
		expect(text).toContain('87%');
		expect(text).toContain('Note has no incoming links');
		expect(text).toContain('notes/A.md');
		expect(text).toContain('broken-link');
		expect(text).toContain('50%');
		// Health header renders the four axes as percent text, never color-only.
		expect(text).toContain('Connectivity');
		expect(text).toContain('92%');

		const keptRow = rows()[0];
		const header = harness.container.querySelector('.sgh-dashboard-health');
		const replacement = makeFinding({
			id: 'keep-me',
			kind: 'orphan',
			confidence: 0.87,
			explanation: 'Updated explanation after rerun',
		});
		harness.dispatch(makeReport([replacement]));

		expect(rows()).toHaveLength(1);
		expect(harness.container.textContent).toContain('Updated explanation after rerun');
		// No remount: the keyed row node and the header node are the same DOM nodes.
		expect(rows()[0]).toBe(keptRow);
		expect(harness.container.querySelector('.sgh-dashboard-health')).toBe(header);
	});

	it('renders hostile explanation and note strings as literal text, never markup', () => {
		const hostile = makeFinding({
			id: 'hostile',
			explanation: '<img src=x onerror="alert(1)">',
			notes: ['<script>alert(1)</script>'],
		});
		const harness = createHarness();
		harness.dispatch(makeReport([hostile]));

		const text = harness.container.textContent ?? '';
		expect(text).toContain('<img src=x onerror="alert(1)">');
		expect(text).toContain('<script>alert(1)</script>');
		expect(harness.container.querySelectorAll('img')).toHaveLength(0);
		expect(harness.container.querySelectorAll('script')).toHaveLength(0);
	});

	it('invokes the injected repair callback exactly once with the clicked finding', () => {
		const finding = makeFinding({ id: 'repairable' });
		const harness = createHarness();
		harness.dispatch(makeReport([finding]));

		const button = harness.container.querySelector<HTMLButtonElement>('.sgh-finding-repair');
		expect(button).not.toBeNull();
		button?.click();

		expect(harness.onRepair).toHaveBeenCalledTimes(1);
		expect(harness.onRepair).toHaveBeenCalledWith(finding);
	});

	it('exposes the dispatched report findings array by raw reference (no deep proxy or copy)', () => {
		const findings = [makeFinding({ id: 'identity' })];
		const seed = makeReport([makeFinding({ id: 'seeded' })]);
		const harness = createHarness(seed);
		// Constructor seed pulls the last report by reference too.
		expect(harness.store.findings).toBe(seed.findings);

		harness.dispatch(makeReport(findings));
		expect(harness.store.findings).toBe(findings);
	});
});
