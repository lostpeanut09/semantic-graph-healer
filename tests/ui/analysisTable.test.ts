import { flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
	DetectionReport,
	Finding,
	TopologicalMetricRecord,
} from '../../src/core/detection/types';
import AnalysisTable from '../../src/ui/AnalysisTable.svelte';
import Dashboard from '../../src/ui/Dashboard.svelte';
import { DashboardStore } from '../../src/ui/dashboardStore.svelte';

/**
 * Analysis table tab (VIW-09): read-only sortable metric rows over the store
 * report, em dash for absent optionals, and an honest truncated notice with
 * both counts derived as metrics.length < graph.nodes.
 */

function makeMetric(overrides: Partial<TopologicalMetricRecord> = {}): TopologicalMetricRecord {
	return {
		path: 'notes/A.md',
		inDegree: 1,
		outDegree: 2,
		degree: 3,
		community: 4,
		...overrides,
	};
}

function makeFinding(overrides: Partial<Finding> = {}): Finding {
	return {
		id: 'finding-1',
		kind: 'orphan',
		confidence: 0.9,
		notes: ['notes/A.md'],
		explanation: 'Note has no incoming links',
		suggestion: { kind: 'reconnect-orphan', payload: { note: 'notes/A.md' } },
		...overrides,
	};
}

function makeReport(
	findings: readonly Finding[],
	metrics: readonly TopologicalMetricRecord[],
	totalNotes: number,
): DetectionReport {
	return {
		findings,
		health: {
			connectivity: 0.87,
			linkIntegrity: 0.92,
			structure: 0.75,
			freshness: 1,
			densityBand: 'sparse',
		},
		metrics,
		summary: {
			notes: totalNotes,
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
		graph: { nodes: totalNotes, edges: 2, unresolved: 0 },
		factCoverage: { notesWithFacts: totalNotes, totalNotes },
		detectorErrors: [],
	};
}

const cleanups: Array<() => void> = [];

afterEach(() => {
	while (cleanups.length > 0) cleanups.pop()?.();
});

function mountTable(props: {
	metrics: readonly TopologicalMetricRecord[];
	truncatedMetrics: boolean;
	totalNotes: number;
}): HTMLElement {
	const container = createDiv();
	document.body.appendChild(container);
	const component = mount(AnalysisTable, { target: container, props });
	flushSync();
	cleanups.push(() => {
		void unmount(component);
		container.remove();
	});
	return container;
}

function mountDashboard(report: DetectionReport): HTMLElement {
	const container = createDiv();
	document.body.appendChild(container);
	const reports = new EventTarget();
	const store = new DashboardStore({ reports, getLastReport: () => report });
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
	flushSync();
	cleanups.push(() => {
		void unmount(component);
		store.dispose();
		container.remove();
	});
	return container;
}

function rowPaths(container: HTMLElement): string[] {
	return Array.from(container.querySelectorAll<HTMLElement>('.sgh-analysis-row')).map(
		(row) => row.querySelector<HTMLElement>('[data-field="path"]')?.textContent?.trim() ?? '',
	);
}

function clickSort(container: HTMLElement, key: string): void {
	const button = container.querySelector<HTMLButtonElement>(`button[data-sort="${key}"]`);
	expect(button).not.toBeNull();
	button?.click();
	flushSync();
}

describe('analysis table', () => {
	it('renders one row per metric with em dashes for absent optionals and null community', () => {
		const container = mountTable({
			metrics: [
				makeMetric({ path: 'notes/B.md', pageRank: 0.5, betweenness: 0.25, community: 7 }),
				makeMetric({ path: 'notes/A.md', community: null }),
			],
			truncatedMetrics: false,
			totalNotes: 2,
		});
		expect(rowPaths(container)).toEqual(['notes/A.md', 'notes/B.md']);
		const rows = Array.from(container.querySelectorAll<HTMLElement>('.sgh-analysis-row'));
		const a = rows[0];
		expect(a?.querySelector('[data-field="pageRank"]')?.textContent?.trim()).toBe('\u2014');
		expect(a?.querySelector('[data-field="betweenness"]')?.textContent?.trim()).toBe('\u2014');
		expect(a?.querySelector('[data-field="community"]')?.textContent?.trim()).toBe('\u2014');
		expect(a?.querySelector('[data-field="inDegree"]')?.textContent?.trim()).toBe('1');
		const b = rows[1];
		expect(b?.querySelector('[data-field="pageRank"]')?.textContent?.trim()).toBe('0.5');
		expect(b?.querySelector('[data-field="community"]')?.textContent?.trim()).toBe('7');
		expect(container.textContent).not.toContain('undefined');
	});

	it('defaults to path ascending, sorts numeric descending with path tie-break and absent last', () => {
		const container = mountTable({
			metrics: [
				makeMetric({ path: 'notes/C.md', pageRank: 0.5 }),
				makeMetric({ path: 'notes/A.md', pageRank: 0.9 }),
				makeMetric({ path: 'notes/B.md', pageRank: 0.5 }),
				makeMetric({ path: 'notes/D.md' }),
			],
			truncatedMetrics: false,
			totalNotes: 4,
		});
		expect(rowPaths(container)).toEqual([
			'notes/A.md',
			'notes/B.md',
			'notes/C.md',
			'notes/D.md',
		]);
		clickSort(container, 'pageRank');
		expect(rowPaths(container)).toEqual([
			'notes/A.md',
			'notes/B.md',
			'notes/C.md',
			'notes/D.md',
		]);
		// Ascending direction: absent still last, ties by path ascending.
		clickSort(container, 'pageRank');
		expect(rowPaths(container)).toEqual([
			'notes/B.md',
			'notes/C.md',
			'notes/A.md',
			'notes/D.md',
		]);
	});

	it('shows a truncated notice with both counts only when truncatedMetrics is set', () => {
		const truncated = mountTable({
			metrics: [makeMetric(), makeMetric({ path: 'notes/B.md' })],
			truncatedMetrics: true,
			totalNotes: 5,
		});
		const notice = truncated.querySelector('.sgh-analysis-truncated');
		expect(notice).not.toBeNull();
		expect(notice?.textContent).toContain('2');
		expect(notice?.textContent).toContain('5');
		expect(notice?.textContent?.toLowerCase()).toContain('truncated');

		const complete = mountTable({
			metrics: [makeMetric()],
			truncatedMetrics: false,
			totalNotes: 1,
		});
		expect(complete.querySelector('.sgh-analysis-truncated')).toBeNull();
	});

	it('through Dashboard derives truncation from metrics shorter than graph nodes', () => {
		const shortReport = makeReport(
			[makeFinding()],
			[makeMetric(), makeMetric({ path: 'notes/B.md' })],
			5,
		);
		const short = mountDashboard(shortReport);
		short.querySelector<HTMLButtonElement>('[data-tab="analysis"]')?.click();
		flushSync();
		const shortNotice = short.querySelector('.sgh-analysis-truncated');
		expect(shortNotice?.textContent).toContain('2');
		expect(shortNotice?.textContent).toContain('5');

		const fullReport = makeReport([makeFinding()], [makeMetric()], 1);
		const full = mountDashboard(fullReport);
		full.querySelector<HTMLButtonElement>('[data-tab="analysis"]')?.click();
		flushSync();
		expect(full.querySelector('.sgh-analysis-truncated')).toBeNull();
		expect(rowPaths(full)).toEqual(['notes/A.md']);
	});

	it('bounds the rendered rows on a large vault and says how many of how many are shown', () => {
		const metrics = Array.from({ length: 5000 }, (_, i) =>
			makeMetric({ path: `notes/N${String(i).padStart(4, '0')}.md`, degree: i }),
		);
		const container = mountTable({ metrics, truncatedMetrics: false, totalNotes: 5000 });
		const rendered = container.querySelectorAll('.sgh-analysis-row');
		expect(rendered.length).toBeLessThan(5000);
		expect(rendered.length).toBeGreaterThan(0);
		const notice = container.querySelector('.sgh-analysis-capped');
		expect(notice).not.toBeNull();
		expect(notice?.textContent).toContain('5000');
		expect(notice?.textContent).toContain(String(rendered.length));
	});

	it('exposes the active sort column and direction to assistive technology', () => {
		const container = mountTable({
			metrics: [makeMetric({ path: 'notes/B.md', degree: 1 }), makeMetric({ path: 'notes/A.md', degree: 9 })],
			truncatedMetrics: false,
			totalNotes: 2,
		});
		const thFor = (key: string) =>
			container.querySelector<HTMLElement>(`button[data-sort="${key}"]`)?.closest('th');
		expect(thFor('path')?.getAttribute('aria-sort')).toBe('ascending');
		expect(thFor('degree')?.getAttribute('aria-sort')).toBeNull();

		container.querySelector<HTMLButtonElement>('button[data-sort="degree"]')?.click();
		flushSync();
		expect(thFor('degree')?.getAttribute('aria-sort')).toBe('descending');
		expect(thFor('path')?.getAttribute('aria-sort')).toBeNull();
		expect(
			container.querySelector<HTMLButtonElement>('button[data-sort="degree"]')?.getAttribute('aria-label'),
		).toContain('descending');
	});

	it('renders an honest empty state for an empty metrics list', () => {
		const container = mountTable({ metrics: [], truncatedMetrics: false, totalNotes: 0 });
		expect(container.querySelectorAll('.sgh-analysis-row')).toHaveLength(0);
		expect(container.querySelector('.sgh-analysis-empty')).not.toBeNull();
		expect(container.querySelector('.sgh-analysis-empty')?.textContent?.trim().length).toBeGreaterThan(0);
	});

	it('cycles every sortable column through its handler in both directions', () => {
		const metrics = [
			makeMetric({ path: 'notes/B.md', inDegree: 2, outDegree: 1, degree: 3, community: 2, pageRank: 0.2, betweenness: 0.1 }),
			makeMetric({ path: 'notes/A.md', inDegree: 1, outDegree: 2, degree: 3, community: 1, pageRank: 0.1, betweenness: 0.2 }),
		];
		const container = mountTable({ metrics, truncatedMetrics: false, totalNotes: 2 });
		for (const key of ['path', 'inDegree', 'outDegree', 'degree', 'community', 'pageRank', 'betweenness']) {
			for (const direction of ['descending', 'ascending']) {
				clickSort(container, key);
				expect(
					container.querySelector<HTMLElement>(`button[data-sort="${key}"]`)?.closest('th')?.getAttribute('aria-sort'),
				).toBe(direction);
			}
			expect(container.querySelectorAll('.sgh-analysis-row')).toHaveLength(2);
		}
	});
});
