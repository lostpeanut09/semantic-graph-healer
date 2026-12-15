import { readFileSync } from 'node:fs';
import { flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DetectionReport, Finding } from '../../src/core/detection/types';
import { DETECTION_REPORT_EVENT } from '../../src/services/detectionService';
import Dashboard from '../../src/ui/Dashboard.svelte';
import { DashboardStore } from '../../src/ui/dashboardStore.svelte';
import { ROW_HEIGHT } from '../../src/ui/virtualList';

/**
 * Keyboard/ARIA/target contract over the windowed list: exactly one tab stop,
 * arrow/Home/End travel that scrolls and focuses together, focused-row-only
 * tabbable buttons, named controls, and focus that never falls to body when
 * the focused finding is removed.
 */

function makeFinding(id: string, overrides: Partial<Finding> = {}): Finding {
	return {
		id,
		kind: 'orphan',
		confidence: 0.9,
		notes: ['notes/A.md'],
		explanation: `Explanation for ${id}`,
		suggestion: { kind: 'reconnect-orphan', payload: { note: 'notes/A.md' } },
		...overrides,
	};
}

function makeFindings(count: number): Finding[] {
	return Array.from({ length: count }, (_, i) => makeFinding(`finding-${i}`));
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
	onRepair: ReturnType<typeof vi.fn<(finding: Finding) => void>>;
	onIgnore: ReturnType<typeof vi.fn<(finding: Finding) => void>>;
	dispatch(report: DetectionReport): void;
	rows(): HTMLElement[];
	rowById(id: string): HTMLElement | undefined;
	listEl(): HTMLElement;
	activeRowId(): string | undefined;
	keydown(key: string): void;
	focusRow(id: string): void;
}

const harnesses: Harness[] = [];

function createHarness(findings: readonly Finding[]): Harness {
	const container = createDiv();
	document.body.appendChild(container);
	const reports = new EventTarget();
	const store = new DashboardStore({ reports, getLastReport: () => makeReport(findings) });
	const onRepair = vi.fn<(finding: Finding) => void>();
	const onIgnore = vi.fn<(finding: Finding) => void>();
	const component = mount(Dashboard, {
		target: container,
		props: {
			store,
			onRepair,
			onApplyAll: vi.fn<(ids: readonly string[]) => void>(),
			onIgnore,
			viewportHeightOverride: 440,
		},
	});
	const harness: Harness = {
		container,
		store,
		component,
		onRepair,
		onIgnore,
		dispatch(report) {
			reports.dispatchEvent(new CustomEvent(DETECTION_REPORT_EVENT, { detail: report }));
			flushSync();
		},
		rows() {
			return Array.from(container.querySelectorAll<HTMLElement>('.sgh-finding-row'));
		},
		rowById(id) {
			return this.rows().find((row) => row.dataset.findingId === id);
		},
		listEl() {
			const el = container.querySelector<HTMLElement>('.sgh-dashboard-findings');
			if (el === null) throw new Error('findings list container missing');
			return el;
		},
		activeRowId() {
			return (document.activeElement as HTMLElement | null)?.dataset?.findingId;
		},
		keydown(key) {
			const target = document.activeElement;
			if (target === null) throw new Error('no active element to receive keydown');
			target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
		},
		focusRow(id) {
			const row = this.rowById(id);
			if (row === undefined) throw new Error(`row ${id} not rendered`);
			row.focus();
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
	if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
});

describe('roving tabindex and keyboard travel', () => {
	it('keeps exactly one row in the tab order, with list/listitem semantics and no option roles', () => {
		const harness = createHarness(makeFindings(30));
		flushSync();

		const rows = harness.rows();
		expect(rows.length).toBeGreaterThan(1);
		const tabbable = rows.filter((row) => row.tabIndex === 0);
		expect(tabbable).toHaveLength(1);
		expect(tabbable[0]?.dataset.findingId).toBe('finding-0');
		for (const row of rows) {
			if (row !== tabbable[0]) expect(row.tabIndex).toBe(-1);
			expect(row.getAttribute('role')).toBe('listitem');
		}
		expect(harness.listEl().getAttribute('role')).toBe('list');
		expect(harness.container.querySelectorAll('[role="option"]')).toHaveLength(0);
	});

	it('ArrowDown and ArrowUp move focus row by row, scrolling so the focused row stays rendered', async () => {
		const harness = createHarness(makeFindings(5000));
		flushSync();
		harness.focusRow('finding-0');

		for (let i = 1; i <= 30; i += 1) {
			harness.keydown('ArrowDown');
			await vi.waitFor(() => {
				expect(harness.activeRowId()).toBe(`finding-${i}`);
			});
		}
		expect(harness.rowById('finding-30')).toBeDefined();

		harness.keydown('ArrowUp');
		await tick();
		await vi.waitFor(() => {
			expect(harness.activeRowId()).toBe('finding-29');
		});
	});

	it('Home and End jump to the first and last filtered rows with scroll following focus', async () => {
		const harness = createHarness(makeFindings(5000));
		flushSync();
		harness.focusRow('finding-0');

		harness.keydown('End');
		await vi.waitFor(() => {
			expect(harness.activeRowId()).toBe('finding-4999');
		});
		expect(harness.rowById('finding-4999')).toBeDefined();

		harness.keydown('Home');
		await vi.waitFor(() => {
			expect(harness.activeRowId()).toBe('finding-0');
		});
		expect(harness.rowById('finding-0')).toBeDefined();
	});

	it("makes only the focused row's buttons tabbable and gives every control an accessible name", async () => {
		const harness = createHarness(makeFindings(30));
		flushSync();
		harness.focusRow('finding-0');
		harness.keydown('ArrowDown');
		await vi.waitFor(() => {
			expect(harness.activeRowId()).toBe('finding-1');
		});

		const allButtons = Array.from(
			harness.container.querySelectorAll<HTMLButtonElement>('.sgh-finding-row button'),
		);
		expect(allButtons.length).toBeGreaterThan(0);
		for (const button of allButtons) {
			const row = button.closest<HTMLElement>('.sgh-finding-row');
			expect(button.tabIndex).toBe(row?.dataset.findingId === 'finding-1' ? 0 : -1);
			const name = (button.getAttribute('aria-label') ?? button.textContent ?? '').trim();
			expect(name.length).toBeGreaterThan(0);
		}
		const tabbableButtons = allButtons.filter((button) => button.tabIndex === 0);
		// Repair, Ignore, Reasoning, and Graph are the focused row's tabbable actions.
		expect(tabbableButtons).toHaveLength(4);

		for (const checkbox of Array.from(
			harness.container.querySelectorAll<HTMLInputElement>('.sgh-finding-select'),
		)) {
			expect((checkbox.getAttribute('aria-label') ?? '').trim().length).toBeGreaterThan(0);
		}
	});
});

describe('focus survival and row activation', () => {
	it('moves focus to the next surviving row, else the previous, when the focused finding is removed', async () => {
		const a = makeFinding('a');
		const b = makeFinding('b');
		const c = makeFinding('c');
		const d = makeFinding('d');
		const harness = createHarness([a, b, c, d]);
		flushSync();
		harness.focusRow('b');
		expect(harness.activeRowId()).toBe('b');

		harness.dispatch(makeReport([a, c, d]));
		await vi.waitFor(() => {
			expect(harness.activeRowId()).toBe('c');
		});
		expect(document.activeElement).not.toBe(document.body);

		harness.dispatch(makeReport([a, d]));
		await vi.waitFor(() => {
			expect(harness.activeRowId()).toBe('d');
		});

		harness.dispatch(makeReport([a]));
		await vi.waitFor(() => {
			expect(harness.activeRowId()).toBe('a');
		});
		expect(document.activeElement).not.toBe(document.body);
	});

	it('lands focus on the list container, never body, when removal empties the list', async () => {
		const harness = createHarness([makeFinding('only')]);
		flushSync();
		harness.focusRow('only');

		harness.dispatch(makeReport([]));
		await vi.waitFor(() => {
			expect(document.activeElement).toBe(harness.listEl());
		});
		expect(document.activeElement).not.toBe(document.body);
	});

	it('Enter invokes repair once for the focused row and Space toggles its selection', async () => {
		const findings = makeFindings(10);
		const harness = createHarness(findings);
		flushSync();
		harness.focusRow('finding-0');
		harness.keydown('ArrowDown');
		await vi.waitFor(() => {
			expect(harness.activeRowId()).toBe('finding-1');
		});

		harness.keydown('Enter');
		await tick();
		expect(harness.onRepair).toHaveBeenCalledTimes(1);
		expect(harness.onRepair).toHaveBeenCalledWith(findings[1]);

		harness.keydown(' ');
		await tick();
		flushSync();
		expect([...harness.store.selectedIds]).toEqual(['finding-1']);
		expect(harness.onRepair).toHaveBeenCalledTimes(1);
	});

	it('does not treat Enter/Space from row controls as row activation', async () => {
		const findings = makeFindings(10);
		const harness = createHarness(findings);
		flushSync();
		harness.focusRow('finding-0');
		const row = harness.rowById('finding-0');
		if (row === undefined) throw new Error('row missing');
		const ignoreButton = row.querySelector<HTMLButtonElement>('.sgh-finding-ignore');
		if (ignoreButton === null) throw new Error('ignore button missing');
		ignoreButton.focus();
		flushSync();
		ignoreButton.dispatchEvent(
			new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
		);
		await tick();
		// The browser activates the focused button itself; the list handler must
		// never also dispatch Repair for a keydown originating on a control.
		expect(harness.onRepair).not.toHaveBeenCalled();
		ignoreButton.click();
		expect(harness.onIgnore).toHaveBeenCalledTimes(1);
		expect(harness.onIgnore).toHaveBeenCalledWith(findings[0]);
		expect(harness.onRepair).not.toHaveBeenCalled();

		const checkbox = row.querySelector<HTMLInputElement>('.sgh-finding-select');
		if (checkbox === null) throw new Error('checkbox missing');
		checkbox.focus();
		flushSync();
		checkbox.dispatchEvent(
			new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true }),
		);
		await tick();
		flushSync();
		expect([...harness.store.selectedIds]).toEqual([]);
		expect(harness.onRepair).not.toHaveBeenCalled();
	});

	it('restarts the findings window at the top after a tab round-trip', async () => {
		const harness = createHarness(makeFindings(5000));
		flushSync();
		harness.focusRow('finding-0');
		harness.keydown('End');
		await vi.waitFor(() => {
			expect(harness.activeRowId()).toBe('finding-4999');
		});

		const analysisTab = harness.container.querySelector<HTMLElement>('[data-tab="analysis"]');
		const findingsTab = harness.container.querySelector<HTMLElement>('[data-tab="findings"]');
		if (analysisTab === null || findingsTab === null) throw new Error('tab missing');
		analysisTab.click();
		flushSync();
		findingsTab.click();
		flushSync();
		// The remounted scroll container starts at the top; the window must
		// render the first findings again, not a blank offset into the spacer.
		expect(harness.rowById('finding-0')).toBeDefined();
		expect(harness.rowById('finding-4999')).toBeUndefined();
	});

	it('wires the tabs to their panels with roving tabindex and arrow-key travel', async () => {
		const harness = createHarness(makeFindings(3));
		flushSync();
		const tabs = Array.from(
			harness.container.querySelectorAll<HTMLElement>('.sgh-dashboard-tab'),
		);
		expect(tabs).toHaveLength(3);
		for (const tab of tabs) {
			const kind = tab.getAttribute('data-tab');
			expect(tab.id).toBe(`sgh-tab-${kind ?? ''}`);
			expect(tab.getAttribute('aria-controls')).toBe(`sgh-panel-${kind ?? ''}`);
		}
		// Only the active branch renders its panel; it is wired to its tab.
		const findingsPanel = harness.container.querySelector<HTMLElement>('#sgh-panel-findings');
		expect(findingsPanel?.getAttribute('role')).toBe('tabpanel');
		expect(findingsPanel?.getAttribute('aria-labelledby')).toBe('sgh-tab-findings');
		// Roving tabindex: only the selected tab is a tab stop.
		expect(tabs.map((tab) => tab.tabIndex)).toEqual([0, -1, -1]);

		const findingsTab = tabs[0] as HTMLElement;
		findingsTab.focus();
		findingsTab.dispatchEvent(
			new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }),
		);
		await tick();
		flushSync();
		expect(document.activeElement?.getAttribute('data-tab')).toBe('analysis');
		expect(tabs[1]?.getAttribute('aria-selected')).toBe('true');
		const analysisPanel = harness.container.querySelector<HTMLElement>('#sgh-panel-analysis');
		expect(analysisPanel?.getAttribute('role')).toBe('tabpanel');
		expect(analysisPanel?.getAttribute('aria-labelledby')).toBe('sgh-tab-analysis');

		(document.activeElement as HTMLElement).dispatchEvent(
			new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true }),
		);
		await tick();
		flushSync();
		expect(document.activeElement?.getAttribute('data-tab')).toBe('reasoning');

		(document.activeElement as HTMLElement).dispatchEvent(
			new KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true }),
		);
		await tick();
		flushSync();
		expect(document.activeElement?.getAttribute('data-tab')).toBe('findings');
		expect(tabs.map((tab) => tab.tabIndex)).toEqual([0, -1, -1]);
	});

	it('lands focus on the list container, never body, when wheel scroll carries the focused row out of the window', async () => {
		const harness = createHarness(makeFindings(5000));
		flushSync();
		harness.focusRow('finding-0');
		expect(harness.activeRowId()).toBe('finding-0');

		// Simulate a deep mouse-wheel scroll: the focused row unmounts, and in a
		// real browser focus would fall to <body>.
		const list = harness.listEl();
		list.scrollTop = 44 * 4000;
		list.dispatchEvent(new Event('scroll'));
		await vi.waitFor(() => {
			expect(harness.rowById('finding-0')).toBeUndefined();
		});
		await vi.waitFor(() => {
			expect(document.activeElement).toBe(list);
		});
		expect(document.activeElement).not.toBe(document.body);
	});

	it('ships one border-box finding-row rule and 44px onboarding controls in styles.css', () => {
		const css = readFileSync('styles.css', 'utf8');
		const rowRules = css.match(/\.sgh-finding-row\s*\{[^}]*\}/g) ?? [];
		// One merged rule: the later fixed-height rule must not shrink the
		// content box under the 44px buttons or break the ROW_HEIGHT math.
		expect(rowRules).toHaveLength(1);
		expect(rowRules[0]).toContain('box-sizing: border-box');
		expect(rowRules[0]).toContain('min-height: 44px');
		expect(css).toContain('.sgh-onboarding button');
		expect(css).toContain('.sgh-onboarding input');
	});

	it('exposes confidence as percent text and keeps the 44px row-height contract pinned', () => {
		const harness = createHarness([makeFinding('pct', { confidence: 0.87 })]);
		flushSync();
		expect(harness.container.textContent).toContain('87%');
		expect(ROW_HEIGHT).toBe(44);
	});
});
