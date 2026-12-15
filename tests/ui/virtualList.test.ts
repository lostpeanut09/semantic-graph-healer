import { flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DetectionReport, Finding } from '../../src/core/detection/types';
import { DETECTION_REPORT_EVENT } from '../../src/services/detectionService';
import Dashboard from '../../src/ui/Dashboard.svelte';
import { OVERSCAN, ROW_HEIGHT, computeWindow, sliceWindow } from '../../src/ui/virtualList';
import { DashboardStore } from '../../src/ui/dashboardStore.svelte';

/**
 * Pure windowing math: exact spacer/slice bounds at the top, middle, beyond
 * the maximum, and zero cases. No DOM, no measurement, no timing assertions.
 */
describe('virtual list windowing math', () => {
	it('pins the row height contract at exactly 44 (the minimum target unit)', () => {
		expect(ROW_HEIGHT).toBe(44);
		expect(OVERSCAN).toBe(8);
	});

	it('at the top of a 5,000-row list renders a bounded window with the full spacer height', () => {
		const win = computeWindow({ scrollTop: 0, viewportHeight: 440, rowCount: 5000 });
		expect(win.startIndex).toBe(0);
		// 10 visible rows (440 / 44) + 2 x OVERSCAN = 26, at most 50 by contract.
		expect(win.endIndex).toBeLessThanOrEqual(10 + 2 * OVERSCAN);
		expect(win.endIndex - win.startIndex).toBeLessThanOrEqual(50);
		expect(win.spacerHeight).toBe(5000 * ROW_HEIGHT);
		expect(win.offsetY).toBe(0);
	});

	it('scrolling to row 100 starts the window exactly OVERSCAN rows earlier', () => {
		const items = Array.from({ length: 5000 }, (_, i) => `finding-${i}`);
		const win = computeWindow({
			scrollTop: 100 * ROW_HEIGHT,
			viewportHeight: 440,
			rowCount: items.length,
		});
		expect(win.startIndex).toBe(100 - OVERSCAN);
		expect(sliceWindow(items, win)[0]).toBe('finding-92');
		expect(win.offsetY).toBe((100 - OVERSCAN) * ROW_HEIGHT);
		expect(win.spacerHeight).toBe(5000 * ROW_HEIGHT);
	});

	it('clamps a scroll position beyond the maximum without overshoot or negative indices', () => {
		const win = computeWindow({
			scrollTop: 999999 * ROW_HEIGHT,
			viewportHeight: 440,
			rowCount: 5000,
		});
		expect(win.endIndex).toBe(5000);
		expect(win.startIndex).toBeGreaterThanOrEqual(0);
		expect(win.startIndex).toBeLessThanOrEqual(win.endIndex);
		expect(win.offsetY).toBe(win.startIndex * ROW_HEIGHT);
		expect(win.spacerHeight).toBe(5000 * ROW_HEIGHT);
	});

	it('clamps a negative scroll position to the top', () => {
		const win = computeWindow({ scrollTop: -440, viewportHeight: 440, rowCount: 5000 });
		expect(win.startIndex).toBe(0);
		expect(win.offsetY).toBe(0);
	});

	it('returns an empty zero-height window for zero rows and zero viewport, with no NaN anywhere', () => {
		const noRows = computeWindow({ scrollTop: 0, viewportHeight: 440, rowCount: 0 });
		expect(noRows).toEqual({ startIndex: 0, endIndex: 0, spacerHeight: 0, offsetY: 0 });

		const noViewport = computeWindow({ scrollTop: 0, viewportHeight: 0, rowCount: 5000 });
		expect(noViewport).toEqual({ startIndex: 0, endIndex: 0, spacerHeight: 0, offsetY: 0 });

		for (const win of [noRows, noViewport]) {
			expect(Number.isFinite(win.startIndex)).toBe(true);
			expect(Number.isFinite(win.endIndex)).toBe(true);
			expect(Number.isFinite(win.spacerHeight)).toBe(true);
			expect(Number.isFinite(win.offsetY)).toBe(true);
		}
		expect(sliceWindow([], noRows)).toEqual([]);
	});
});

/**
 * Component leg: a real store feeds the mounted Dashboard with thousands of
 * findings; geometry is injected through the viewport override because jsdom
 * has no layout engine. Bounds are count-asserted, never time-asserted.
 */

function makeFindings(count: number): Finding[] {
	return Array.from({ length: count }, (_, i) => ({
		id: `finding-${i}`,
		kind: i % 2 === 0 ? ('orphan' as const) : ('broken-link' as const),
		confidence: 0.9,
		notes: [`notes/n${i}.md`],
		explanation: `Finding number ${i}`,
		suggestion: { kind: 'reconnect-orphan' as const, payload: { note: `notes/n${i}.md` } },
	}));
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
	store: DashboardStore;
	component: ReturnType<typeof mount>;
	dispatch(report: DetectionReport): void;
	rows(): HTMLElement[];
	rowIds(): (string | undefined)[];
	scrollListTo(scrollTop: number): HTMLElement;
}

const harnesses: Harness[] = [];

function createHarness(findings: readonly Finding[]): Harness {
	const container = document.createElement('div');
	document.body.appendChild(container);
	const reports = new EventTarget();
	const store = new DashboardStore({ reports, getLastReport: () => makeReport(findings) });
	const component = mount(Dashboard, {
		target: container,
		props: {
			store,
			onRepair: vi.fn<(finding: Finding) => void>(),
			onApplyAll: vi.fn<(ids: readonly string[]) => void>(),
			onIgnore: vi.fn<(finding: Finding) => void>(),
			viewportHeightOverride: 440,
		},
	});
	const harness: Harness = {
		container,
		store,
		component,
		dispatch(report) {
			reports.dispatchEvent(new CustomEvent(DETECTION_REPORT_EVENT, { detail: report }));
			flushSync();
		},
		rows() {
			return Array.from(container.querySelectorAll<HTMLElement>('.sgh-finding-row'));
		},
		rowIds() {
			return this.rows().map((row) => row.dataset.findingId);
		},
		scrollListTo(scrollTop) {
			const list = container.querySelector<HTMLElement>('.sgh-dashboard-findings');
			if (list === null) throw new Error('findings list container missing');
			list.scrollTop = scrollTop;
			list.dispatchEvent(new Event('scroll'));
			return list;
		},
	};
	harnesses.push(harness);
	return harness;
}

afterEach(() => {
	for (const harness of harnesses.splice(0)) {
		flushSync(() => {
			void unmount(harness.component);
		});
		harness.store.dispose();
		harness.container.remove();
	}
});

describe('windowed dashboard rendering', () => {
	it('renders at most 50 rows for 5,000 findings while the spacer reports the full height', async () => {
		const harness = createHarness(makeFindings(5000));
		flushSync();

		expect(harness.rows().length).toBeLessThanOrEqual(50);
		expect(harness.rows().length).toBeGreaterThan(0);
		expect(harness.rowIds()[0]).toBe('finding-0');
		const spacer = harness.container.querySelector<HTMLElement>('.sgh-dashboard-list-spacer');
		expect(spacer).not.toBeNull();
		expect(spacer?.style.height).toBe(`${5000 * ROW_HEIGHT}px`);
	});

	it('scrolling to row 100 renders filtered index 100 - OVERSCAN first, still bounded', async () => {
		const harness = createHarness(makeFindings(5000));
		flushSync();
		harness.scrollListTo(100 * ROW_HEIGHT);

		await vi.waitFor(() => {
			expect(harness.rowIds()[0]).toBe(`finding-${100 - OVERSCAN}`);
		});
		expect(harness.rows().length).toBeLessThanOrEqual(50);
		const spacer = harness.container.querySelector<HTMLElement>('.sgh-dashboard-list-spacer');
		expect(spacer?.style.height).toBe(`${5000 * ROW_HEIGHT}px`);
	});

	it('keeps the rendered count bounded for a 10,000-finding report (bench-style leg)', async () => {
		const harness = createHarness(makeFindings(10000));
		flushSync();
		harness.scrollListTo(5000 * ROW_HEIGHT);

		await vi.waitFor(() => {
			expect(harness.rowIds()[0]).toBe(`finding-${5000 - OVERSCAN}`);
		});
		expect(harness.rows().length).toBeLessThanOrEqual(50);
		const spacer = harness.container.querySelector<HTMLElement>('.sgh-dashboard-list-spacer');
		expect(spacer?.style.height).toBe(`${10000 * ROW_HEIGHT}px`);
	});

	it('reuses the DOM node for a surviving row across a one-row scroll increment', async () => {
		const harness = createHarness(makeFindings(5000));
		flushSync();
		harness.scrollListTo(100 * ROW_HEIGHT);
		await vi.waitFor(() => {
			expect(harness.rowIds()[0]).toBe(`finding-${100 - OVERSCAN}`);
		});
		const before = harness.rows().find((row) => row.dataset.findingId === 'finding-100');
		expect(before).toBeDefined();

		harness.scrollListTo(101 * ROW_HEIGHT);
		await vi.waitFor(() => {
			expect(harness.rowIds()[0]).toBe(`finding-${101 - OVERSCAN}`);
		});
		const after = harness.rows().find((row) => row.dataset.findingId === 'finding-100');
		expect(after).toBe(before);
	});

	it('resetting to the top when a kind filter is applied while scrolled deep', async () => {
		const harness = createHarness(makeFindings(5000));
		flushSync();
		harness.scrollListTo(100 * ROW_HEIGHT);
		await vi.waitFor(() => {
			expect(harness.rowIds()[0]).toBe(`finding-${100 - OVERSCAN}`);
		});

		harness.store.setFilters({ kind: 'broken-link' });
		flushSync();

		await vi.waitFor(() => {
			expect(harness.rowIds()[0]).toBe('finding-1');
		});
		const spacer = harness.container.querySelector<HTMLElement>('.sgh-dashboard-list-spacer');
		expect(spacer?.style.height).toBe(`${2500 * ROW_HEIGHT}px`);
	});
});
