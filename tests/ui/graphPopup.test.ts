import { flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
	DetectionReport,
	Finding,
	TopologicalMetricRecord,
} from '../../src/core/detection/types';
import Dashboard from '../../src/ui/Dashboard.svelte';
import GraphPopup from '../../src/ui/GraphPopup.svelte';
import { DashboardStore } from '../../src/ui/dashboardStore.svelte';
import {
	buildNodeDetail,
	type GraphLinkDetail,
	type GraphNodeDetail,
} from '../../src/ui/graphDetail';

/**
 * Graph popup (VIW-07): node/link cards over graphDetail prop shapes, em dash
 * for absent metrics, Esc closes and focus returns to the invoking row.
 */

function makeFinding(overrides: Partial<Finding> = {}): Finding {
	return {
		id: 'finding-1',
		kind: 'orphan',
		confidence: 0.87,
		notes: ['notes/A.md', 'notes/B.md'],
		explanation: 'Note has no incoming links',
		suggestion: { kind: 'reconnect-orphan', payload: { note: 'notes/A.md' } },
		...overrides,
	};
}

function makeMetric(overrides: Partial<TopologicalMetricRecord> = {}): TopologicalMetricRecord {
	return {
		path: 'notes/A.md',
		inDegree: 2,
		outDegree: 3,
		degree: 5,
		community: null,
		...overrides,
	};
}

function makeReport(findings: readonly Finding[], metrics: readonly TopologicalMetricRecord[]): DetectionReport {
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

const cleanups: Array<() => void> = [];

afterEach(() => {
	while (cleanups.length > 0) cleanups.pop()?.();
});

function mountPopup(props: {
	node: GraphNodeDetail;
	link: GraphLinkDetail | null;
	onSelectLink: (link: GraphLinkDetail) => void;
	onClose: () => void;
}): HTMLElement {
	const container = createDiv();
	document.body.appendChild(container);
	const component = mount(GraphPopup, { target: container, props });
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

function escOnPopup(container: HTMLElement): void {
	const popup = container.querySelector<HTMLElement>('.sgh-graph-popup');
	expect(popup).not.toBeNull();
	popup?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
	flushSync();
}

describe('graph popup', () => {
	it('renders node metrics with em dashes for absent fields and never the missing-value word', () => {
		const node = buildNodeDetail(makeMetric(), 'notes/A.md', [makeFinding()]);
		expect(node.pageRank).toBeUndefined();
		const container = mountPopup({
			node,
			link: null,
			onSelectLink: vi.fn<(link: GraphLinkDetail) => void>(),
			onClose: vi.fn<() => void>(),
		});
		expect(container.querySelector('[data-field="path"]')?.textContent?.trim()).toBe('notes/A.md');
		expect(container.querySelector('[data-field="inDegree"]')?.textContent?.trim()).toBe('2');
		expect(container.querySelector('[data-field="community"]')?.textContent?.trim()).toBe('\u2014');
		expect(container.querySelector('[data-field="pageRank"]')?.textContent?.trim()).toBe('\u2014');
		expect(container.querySelector('[data-field="betweenness"]')?.textContent?.trim()).toBe('\u2014');
		expect(container.querySelectorAll('.sgh-graph-popup-link')).toHaveLength(1);
		expect(container.textContent).not.toContain('undefined');
	});

	it('renders two top links that share source, target, kind and explanation at different confidences', () => {
		const node = buildNodeDetail(makeMetric(), 'notes/A.md', [
			makeFinding({ id: 'link-one', confidence: 0.4 }),
			makeFinding({ id: 'link-two', confidence: 0.9 }),
		]);
		// Every link carries its finding id, the stable key the list renders by.
		expect(node.topLinks.map((link) => link.id)).toEqual(['link-one', 'link-two']);
		const container = mountPopup({
			node,
			link: null,
			onSelectLink: vi.fn<(link: GraphLinkDetail) => void>(),
			onClose: vi.fn<() => void>(),
		});
		expect(container.querySelectorAll('.sgh-graph-popup-link')).toHaveLength(2);
	});

	it('selecting a top link calls onSelectLink and renders the link card from props', () => {
		const node = buildNodeDetail(makeMetric({ community: 3, pageRank: 0.42 }), 'notes/A.md', [
			makeFinding(),
		]);
		const onSelectLink = vi.fn<(link: GraphLinkDetail) => void>();
		const container = mountPopup({
			node,
			link: null,
			onSelectLink,
			onClose: vi.fn<() => void>(),
		});
		container.querySelector<HTMLButtonElement>('.sgh-graph-popup-link')?.click();
		flushSync();
		expect(onSelectLink).toHaveBeenCalledTimes(1);
		const link = onSelectLink.mock.calls[0]?.[0];
		expect(link?.source).toBe('notes/A.md');
		expect(link?.target).toBe('notes/B.md');

		const withLink = mountPopup({
			node,
			link: link ?? null,
			onSelectLink: vi.fn<(link: GraphLinkDetail) => void>(),
			onClose: vi.fn<() => void>(),
		});
		const card = withLink.querySelector('.sgh-graph-popup-link-card');
		expect(card?.textContent).toContain('notes/A.md');
		expect(card?.textContent).toContain('notes/B.md');
		expect(card?.textContent).toContain('orphan');
		expect(card?.textContent).toContain('87%');
		expect(card?.textContent).toContain('Note has no incoming links');
	});

	it('gives every top-link button a distinct accessible name carrying target and kind', () => {
		const node = buildNodeDetail(makeMetric(), 'notes/A.md', [
			makeFinding({ id: 'link-a', kind: 'orphan', notes: ['notes/A.md', 'notes/B.md'] }),
			makeFinding({ id: 'link-b', kind: 'cycle', notes: ['notes/A.md', 'notes/C.md'] }),
		]);
		const container = mountPopup({
			node,
			link: null,
			onSelectLink: vi.fn<(link: GraphLinkDetail) => void>(),
			onClose: vi.fn<() => void>(),
		});
		const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>('.sgh-graph-popup-link'));
		expect(buttons).toHaveLength(2);
		for (const button of buttons) {
			expect(button.getAttribute('aria-label')).toBeNull();
		}
		const names = buttons.map((button) => button.textContent?.trim() ?? '');
		expect(names[0]).toContain('notes/B.md');
		expect(names[0]).toContain('orphan');
		expect(names[1]).toContain('notes/C.md');
		expect(names[1]).toContain('cycle');
		expect(names[0]).not.toBe(names[1]);
	});

	it('Escape and the close button each invoke onClose exactly once', () => {
		const node = buildNodeDetail(makeMetric(), 'notes/A.md', [makeFinding()]);
		const onClose = vi.fn<() => void>();
		const container = mountPopup({
			node,
			link: null,
			onSelectLink: vi.fn<(link: GraphLinkDetail) => void>(),
			onClose,
		});
		escOnPopup(container);
		escOnPopup(container);
		expect(onClose).toHaveBeenCalledTimes(1);

		const onClose2 = vi.fn<() => void>();
		const second = mountPopup({
			node,
			link: null,
			onSelectLink: vi.fn<(link: GraphLinkDetail) => void>(),
			onClose: onClose2,
		});
		second.querySelector<HTMLButtonElement>('.sgh-graph-popup-close')?.click();
		second.querySelector<HTMLButtonElement>('.sgh-graph-popup-close')?.click();
		flushSync();
		expect(onClose2).toHaveBeenCalledTimes(1);
	});

	it('through Dashboard builds node detail from metrics plus co-occurring findings and opens the popup', async () => {
		const findings = Array.from({ length: 7 }, (_, i) =>
			makeFinding({ id: `finding-${i}`, notes: ['notes/A.md', `notes/T${i}.md`] }),
		);
		const report = makeReport(findings, [makeMetric({ community: 4, pageRank: 0.5 })]);
		const container = mountDashboard(report);
		const row = Array.from(container.querySelectorAll<HTMLElement>('.sgh-finding-row')).find(
			(el) => el.dataset.findingId === 'finding-3',
		);
		row?.querySelector<HTMLButtonElement>('.sgh-finding-graph')?.click();
		flushSync();
		const popup = container.querySelector('.sgh-graph-popup');
		expect(popup).not.toBeNull();
		expect(popup?.querySelector('[data-field="pageRank"]')?.textContent?.trim()).toBe('0.5');
		expect(popup?.querySelector('[data-field="betweenness"]')?.textContent?.trim()).toBe('\u2014');
		// Top links capped at five co-occurring findings.
		expect(popup?.querySelectorAll('.sgh-graph-popup-link')).toHaveLength(5);
		// Selecting a top link renders the link card.
		popup?.querySelector<HTMLButtonElement>('.sgh-graph-popup-link')?.click();
		flushSync();
		const card = container.querySelector('.sgh-graph-popup-link-card');
		expect(card?.textContent).toContain('notes/A.md');
		expect(card?.textContent).toContain('87%');
		// Esc closes and returns focus to the invoking row.
		escOnPopup(container);
		await tick();
		expect(container.querySelector('.sgh-graph-popup')).toBeNull();
		expect((document.activeElement as HTMLElement | null)?.dataset?.findingId).toBe('finding-3');
	});

	it('Escape pressed outside the popup subtree still closes it through Dashboard', async () => {
		const finding = makeFinding({ id: 'finding-esc', notes: ['notes/A.md', 'notes/B.md'] });
		const container = mountDashboard(makeReport([finding], [makeMetric()]));
		const row = Array.from(container.querySelectorAll<HTMLElement>('.sgh-finding-row')).find(
			(el) => el.dataset.findingId === 'finding-esc',
		);
		row?.querySelector<HTMLButtonElement>('.sgh-finding-graph')?.click();
		flushSync();
		expect(container.querySelector('.sgh-graph-popup')).not.toBeNull();

		// Focus leaves the popup (it is inline in the dashboard DOM, tabbing out
		// is possible); Escape must still close it.
		const select = container.querySelector<HTMLElement>('.sgh-dashboard-kind-filter');
		select?.focus();
		select?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
		await tick();
		flushSync();
		expect(container.querySelector('.sgh-graph-popup')).toBeNull();
	});

	it('a path with no metric record still opens with absent degrees as em dashes', () => {
		const finding = makeFinding({ id: 'finding-z', notes: ['notes/Z.md'] });
		const container = mountDashboard(makeReport([finding], []));
		const row = Array.from(container.querySelectorAll<HTMLElement>('.sgh-finding-row')).find(
			(el) => el.dataset.findingId === 'finding-z',
		);
		row?.querySelector<HTMLButtonElement>('.sgh-finding-graph')?.click();
		flushSync();
		const popup = container.querySelector('.sgh-graph-popup');
		expect(popup).not.toBeNull();
		expect(popup?.querySelector('[data-field="path"]')?.textContent?.trim()).toBe('notes/Z.md');
		expect(popup?.querySelector('[data-field="inDegree"]')?.textContent?.trim()).toBe('\u2014');
		expect(container.textContent).not.toContain('undefined');
	});

	it('renders hostile path and explanation strings as literal text', () => {
		const hostile = '<img src=x onerror=alert(1)>';
		const node: GraphNodeDetail = {
			path: hostile,
			community: null,
			topLinks: [
				{ id: 'hostile-link', source: hostile, target: hostile, kind: 'orphan', confidence: 0.5, explanation: hostile },
			],
		};
		const container = mountPopup({
			node,
			link: node.topLinks[0] ?? null,
			onSelectLink: vi.fn<(link: GraphLinkDetail) => void>(),
			onClose: vi.fn<() => void>(),
		});
		expect(container.textContent).toContain(hostile);
		expect(container.querySelector('img')).toBeNull();
	});
});
