import { App, WorkspaceLeaf } from 'obsidian';
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DetectionReport, Finding } from '../../src/core/detection/types';
import { DETECTION_REPORT_EVENT } from '../../src/services/detectionService';
import SemanticGraphHealerPlugin from '../../src/main';
import Dashboard from '../../src/ui/Dashboard.svelte';
import { DashboardStore } from '../../src/ui/dashboardStore.svelte';
import { DASHBOARD_VIEW_TYPE, DashboardView } from '../../src/ui/dashboardView';
import { createManifest } from '../conftest';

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

/**
 * The mock leaf is constructed with its app (the public typings declare a no-arg
 * constructor because Obsidian creates leaves itself); cast once, here.
 */
const MockLeaf = WorkspaceLeaf as unknown as new (app: App) => WorkspaceLeaf;

/** View-level harness: a real DashboardView over a mock leaf and a fake reports target. */
function createViewHarness(seed: DetectionReport | null = null) {
	const app = App.createConfigured__({ files: {} });
	const leaf = new MockLeaf(app);
	const reports = new EventTarget();
	let lastReport = seed;
	const createdStores: DashboardStore[] = [];
	const view = new DashboardView(leaf, {
		createStore: () => {
			const store = new DashboardStore({ reports, getLastReport: () => lastReport });
			createdStores.push(store);
			return store;
		},
		onRepair: vi.fn<(finding: Finding) => void>(),
	});
	return {
		app,
		leaf,
		view,
		createdStores,
		dispatch(report: DetectionReport): void {
			lastReport = report;
			reports.dispatchEvent(new CustomEvent(DETECTION_REPORT_EVENT, { detail: report }));
			flushSync();
		},
	};
}

describe('dashboard lifecycle', () => {
	it('mounts exactly once on a second onOpen and keeps one subscription', async () => {
		const harness = createViewHarness();
		await harness.view.onOpen();
		await harness.view.onOpen();

		expect(harness.createdStores).toHaveLength(1);
		expect(harness.view.contentEl.querySelectorAll('.sgh-dashboard')).toHaveLength(1);

		const store = harness.createdStores[0] as DashboardStore;
		const before = store.version;
		harness.dispatch(makeReport([makeFinding({ id: 'one-update' })]));
		// One live subscription: a single dispatch bumps the version exactly once.
		expect(store.version).toBe(before + 1);
		expect(harness.view.contentEl.querySelectorAll('.sgh-finding-row')).toHaveLength(1);
		await harness.view.onClose();
	});

	it('remounts fresh after close and seeds a report dispatched while closed, without duplicating rows', async () => {
		const harness = createViewHarness(makeReport([makeFinding({ id: 'first-open' })]));
		await harness.view.onOpen();
		expect(harness.view.contentEl.querySelectorAll('.sgh-finding-row')).toHaveLength(1);

		await harness.view.onClose();
		expect(harness.view.contentEl.querySelectorAll('.sgh-dashboard')).toHaveLength(0);
		const closedStore = harness.createdStores[0] as DashboardStore;
		const closedVersion = closedStore.version;

		const whileClosed = makeReport([
			makeFinding({ id: 'while-closed-a', explanation: 'Closed period alpha' }),
			makeFinding({ id: 'while-closed-b', kind: 'cycle', explanation: 'Closed period beta' }),
		]);
		harness.dispatch(whileClosed);
		// The disposed store never sees the closed-period dispatch.
		expect(closedStore.version).toBe(closedVersion);

		await harness.view.onOpen();
		expect(harness.createdStores).toHaveLength(2);
		expect(harness.view.contentEl.querySelectorAll('.sgh-dashboard')).toHaveLength(1);
		// Seeded from getLastReport on reopen: exactly the two closed-period findings.
		expect(harness.view.contentEl.querySelectorAll('.sgh-finding-row')).toHaveLength(2);
		expect(harness.view.contentEl.textContent).toContain('Closed period alpha');
		expect(harness.view.contentEl.textContent).toContain('Closed period beta');
		await harness.view.onClose();
	});

	it('dispose called twice is a no-op the second time', () => {
		const reports = new EventTarget();
		const store = new DashboardStore({ reports, getLastReport: () => null });
		expect(() => {
			store.dispose();
			store.dispose();
		}).not.toThrow();
		const before = store.version;
		reports.dispatchEvent(
			new CustomEvent(DETECTION_REPORT_EVENT, { detail: makeReport([makeFinding()]) }),
		);
		expect(store.version).toBe(before);
	});

	it('the open command resolves to the same view-type string the factory registers', async () => {
		const app = App.createConfigured__({ files: {} });
		const plugin = new SemanticGraphHealerPlugin(app, createManifest());
		const registerSpy = vi.spyOn(plugin, 'registerView');
		const commandSpy = vi.spyOn(plugin, 'addCommand');
		await plugin.onload();

		expect(registerSpy).toHaveBeenCalledWith(DASHBOARD_VIEW_TYPE, expect.any(Function));
		const factory = registerSpy.mock.calls.find(([type]) => type === DASHBOARD_VIEW_TYPE)?.[1];
		expect(factory).toBeDefined();
		const probe = (factory as (leaf: WorkspaceLeaf) => DashboardView)(new MockLeaf(app));
		expect(probe.getViewType()).toBe(DASHBOARD_VIEW_TYPE);

		const command = commandSpy.mock.calls
			.map(([cmd]) => cmd)
			.find((cmd) => cmd.id === 'sgh-open-dashboard');
		expect(command).toBeDefined();
		command?.callback?.();
		await vi.waitFor(() => {
			expect(app.workspace.getLeavesOfType(DASHBOARD_VIEW_TYPE)).toHaveLength(1);
		});
	});
});
