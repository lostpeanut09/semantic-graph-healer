import { App, WorkspaceLeaf } from 'obsidian';
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
	DetectionReport,
	Finding,
	SuggestionKind,
	TopologicalMetricRecord,
} from '../../src/core/detection/types';
import type { MocSuggestion } from '../../src/core/analysis/moc';
import type { AnalysisReport } from '../../src/core/analysis/types';
import type { BatchReport } from '../../src/core/repair/repairPlan';
import { ANALYSIS_REPORT_EVENT, DETECTION_REPORT_EVENT } from '../../src/services/detectionService';
import {
	BATCH_PROGRESS_EVENT,
	REPAIR_REPORT_EVENT,
	type BatchProgressDetail,
} from '../../src/services/repairService';
import SemanticGraphHealerPlugin, {
	runDashboardExport,
	type DashboardExportDeps,
} from '../../src/main';
import Dashboard from '../../src/ui/Dashboard.svelte';
import {
	DashboardStore,
	ignorePairForFinding,
	scopeApplyAllInputs,
} from '../../src/ui/dashboardStore.svelte';
import {
	DASHBOARD_VIEW_TYPE,
	DashboardView,
	type DashboardExportFormat,
} from '../../src/ui/dashboardView';
import { DETECTOR_FILTER_OPTIONS } from '../../src/ui/filters';
import { makeAnalysisReport as makeFullAnalysisReport } from '../automation/fixtures';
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

/** One MOC suggestion: ranking fields plus the typed create-moc payload. */
function makeMoc(overrides: Partial<MocSuggestion> = {}): MocSuggestion {
	return {
		community: 1,
		members: ['notes/A.md', 'notes/B.md'],
		totalMembers: 2,
		suggestedTitle: 'MOC - Notes',
		score: 0.5,
		suggestion: {
			kind: 'create-moc',
			payload: { community: 1, title: 'MOC - Notes', members: ['notes/A.md', 'notes/B.md'] },
		},
		...overrides,
	};
}

/** One metric row: detection-owned fields required, analysis-owned values optional. */
function makeMetric(overrides: Partial<TopologicalMetricRecord> = {}): TopologicalMetricRecord {
	return { path: 'notes/A.md', inDegree: 1, outDegree: 1, degree: 2, community: 0, ...overrides };
}

/** The store reads only mocSuggestions today; the rest of the report is out of scope here. */
function makeAnalysisReport(mocs: readonly MocSuggestion[]): AnalysisReport {
	return { mocSuggestions: mocs } as unknown as AnalysisReport;
}

interface Harness {
	container: HTMLElement;
	reports: EventTarget;
	store: DashboardStore;
	onRepair: ReturnType<typeof vi.fn<(finding: Finding) => void>>;
	onApplyAll: ReturnType<typeof vi.fn<(selectedIds: readonly string[]) => void>>;
	onIgnore: ReturnType<typeof vi.fn<(finding: Finding) => void>>;
	onExport: ReturnType<typeof vi.fn<(format: DashboardExportFormat) => void>>;
	onCreateMoc: ReturnType<typeof vi.fn<(suggestion: MocSuggestion) => void>>;
	component: ReturnType<typeof mount>;
	setLastReport(report: DetectionReport | null): void;
	dispatch(report: DetectionReport): void;
	dispatchAnalysis(report: AnalysisReport): void;
	unmountComponent(): void;
}

const mounted: Harness[] = [];

function createHarness(seed: DetectionReport | null = null, withCreateMoc = true): Harness {
	const container = createDiv();
	document.body.appendChild(container);
	const reports = new EventTarget();
	let lastReport = seed;
	const store = new DashboardStore({
		reports,
		getLastReport: () => lastReport,
	});
	const onRepair = vi.fn<(finding: Finding) => void>();
	const onApplyAll = vi.fn<(selectedIds: readonly string[]) => void>();
	const onIgnore = vi.fn<(finding: Finding) => void>();
	const onExport = vi.fn<(format: DashboardExportFormat) => void>();
	const onCreateMoc = vi.fn<(suggestion: MocSuggestion) => void>();
	const component = mount(Dashboard, {
		target: container,
		props: {
			store,
			onRepair,
			onApplyAll,
			onIgnore,
			onExport,
			...(withCreateMoc ? { onCreateMoc } : {}),
		},
	});
	const harness: Harness = {
		container,
		reports,
		store,
		onRepair,
		onApplyAll,
		onIgnore,
		onExport,
		onCreateMoc,
		component,
		setLastReport(report) {
			lastReport = report;
		},
		dispatch(report) {
			lastReport = report;
			reports.dispatchEvent(new CustomEvent(DETECTION_REPORT_EVENT, { detail: report }));
			flushSync();
		},
		dispatchAnalysis(report) {
			reports.dispatchEvent(new CustomEvent(ANALYSIS_REPORT_EVENT, { detail: report }));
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

describe('dashboard MOC section', () => {
	it('renders one MOC row per suggestion with title, total member count and score, and hands the exact suggestion to Create MOC', () => {
		const first = makeMoc({ community: 1, suggestedTitle: 'MOC - Alpha', totalMembers: 4, score: 0.5 });
		const second = makeMoc({ community: 2, suggestedTitle: 'MOC - Beta', totalMembers: 2, score: 0.87 });
		const harness = createHarness();
		harness.dispatchAnalysis(makeAnalysisReport([first, second]));

		const rows = Array.from(harness.container.querySelectorAll('.sgh-dashboard-moc-row'));
		expect(rows).toHaveLength(2);
		const text = harness.container.querySelector('.sgh-dashboard-mocs')?.textContent ?? '';
		expect(text).toContain('MOC - Alpha');
		expect(text).toContain('4 notes');
		expect(text).toContain('50%');
		expect(text).toContain('MOC - Beta');
		expect(text).toContain('2 notes');
		expect(text).toContain('87%');

		const buttons = Array.from(
			harness.container.querySelectorAll<HTMLButtonElement>('.sgh-dashboard-moc-create'),
		);
		expect(buttons).toHaveLength(2);
		buttons[1]?.click();
		expect(harness.onCreateMoc).toHaveBeenCalledTimes(1);
		expect(harness.onCreateMoc).toHaveBeenCalledWith(second);
	});

	it('gives each Create MOC button a suggestion-specific accessible name', () => {
		const first = makeMoc({ community: 1, suggestedTitle: 'MOC - Alpha' });
		const second = makeMoc({ community: 2, suggestedTitle: 'MOC - Beta' });
		const harness = createHarness();
		harness.dispatchAnalysis(makeAnalysisReport([first, second]));

		const labels = Array.from(
			harness.container.querySelectorAll('.sgh-dashboard-moc-create'),
		).map((button) => button.getAttribute('aria-label'));
		// A screen-reader user hears which suggestion each repeated button acts on.
		expect(labels).toEqual(['Create MOC for MOC - Alpha', 'Create MOC for MOC - Beta']);
	});

	it('renders MOC rows read-only when no onCreateMoc callback is injected', () => {
		const harness = createHarness(null, false);
		harness.dispatchAnalysis(makeAnalysisReport([makeMoc()]));

		expect(harness.container.querySelectorAll('.sgh-dashboard-moc-row')).toHaveLength(1);
		expect(harness.container.querySelector('.sgh-dashboard-moc-create')).toBeNull();
	});

	it('renders a hostile MOC title and member path as literal text, never markup', () => {
		const hostile = makeMoc({
			suggestedTitle: '<img src=x onerror="alert(1)">',
			members: ['<script>alert(1)</script>.md'],
		});
		const harness = createHarness();
		harness.dispatchAnalysis(makeAnalysisReport([hostile]));

		const section = harness.container.querySelector('.sgh-dashboard-mocs');
		expect(section?.textContent).toContain('<img src=x onerror="alert(1)">');
		expect(section?.textContent).toContain('<script>alert(1)</script>');
		expect(harness.container.querySelectorAll('img')).toHaveLength(0);
		expect(harness.container.querySelectorAll('script')).toHaveLength(0);
	});

	it('renders no MOC section before an analysis report arrives', () => {
		const harness = createHarness();
		harness.dispatch(makeReport([makeFinding()]));

		expect(harness.container.querySelector('.sgh-dashboard-mocs')).toBeNull();
	});

	it('keeps duplicate-community rows distinct and ordered, and a smaller report reuses the surviving row', () => {
		const shared = makeMoc({ community: 5, suggestedTitle: 'MOC - Shared' });
		const other = makeMoc({ community: 5, suggestedTitle: 'MOC - Other' });
		const harness = createHarness();
		const titles = () =>
			Array.from(harness.container.querySelectorAll('.sgh-dashboard-moc-title')).map(
				(element) => element.textContent,
			);

		harness.dispatchAnalysis(makeAnalysisReport([shared, other]));
		expect(titles()).toEqual(['MOC - Shared', 'MOC - Other']);
		const otherRow = Array.from(harness.container.querySelectorAll('.sgh-dashboard-moc-row'))[1];

		harness.dispatchAnalysis(makeAnalysisReport([other]));
		const rows = Array.from(harness.container.querySelectorAll('.sgh-dashboard-moc-row'));
		expect(rows).toHaveLength(1);
		expect(titles()).toEqual(['MOC - Other']);
		// Keyed by community plus title: the surviving row is the same DOM node.
		expect(rows[0]).toBe(otherRow);
	});

	it('renders two identical MOC suggestions without a duplicate-key crash', () => {
		// Hostile/imported data can repeat a suggestion verbatim; Svelte's keyed
		// each throws on a duplicate key, which would blank the whole dashboard.
		const twin = makeMoc({ community: 3, suggestedTitle: 'MOC - Twin' });
		const harness = createHarness();

		harness.dispatchAnalysis(makeAnalysisReport([twin, twin]));

		expect(harness.container.querySelectorAll('.sgh-dashboard-moc-row')).toHaveLength(2);
	});

	it('renders a row safely for a suggestion whose payload title is empty and still hands it on', () => {
		const empty = makeMoc({
			suggestedTitle: '',
			suggestion: {
				kind: 'create-moc',
				payload: { community: 1, title: '', members: ['notes/A.md'] },
			},
		});
		const harness = createHarness();
		harness.dispatchAnalysis(makeAnalysisReport([empty]));

		const row = harness.container.querySelector('.sgh-dashboard-moc-row');
		expect(row).not.toBeNull();
		expect(row?.textContent).toContain('2 notes');
		// The UI never refuses it; the planner owns the typed refusal later.
		harness.container.querySelector<HTMLButtonElement>('.sgh-dashboard-moc-create')?.click();
		expect(harness.onCreateMoc).toHaveBeenCalledWith(empty);
	});

	it('keeps exactly one findings row in the roving tab order while the MOC section renders', () => {
		const harness = createHarness();
		harness.dispatch(makeReport([makeFinding({ id: 'nav-a' }), makeFinding({ id: 'nav-b' })]));
		harness.dispatchAnalysis(makeAnalysisReport([makeMoc()]));

		const tabbable = Array.from(
			harness.container.querySelectorAll<HTMLElement>('.sgh-finding-row'),
		).filter((row) => row.getAttribute('tabindex') === '0');
		expect(tabbable).toHaveLength(1);
		// The MOC section lives outside the findings list, so it never joins its registry.
		expect(harness.container.querySelector('.sgh-dashboard-findings .sgh-dashboard-moc-row')).toBeNull();
	});
});

describe('dashboard analysis table', () => {
	const openAnalysisTab = (harness: Harness): void => {
		harness.container.querySelector<HTMLButtonElement>('[data-tab="analysis"]')?.click();
		flushSync();
	};

	it('renders PageRank and betweenness from the analysis report, not the detection report', () => {
		const harness = createHarness();
		harness.dispatch({ ...makeReport([]), metrics: [makeMetric({ path: 'notes/A.md', inDegree: 9 })] });
		harness.dispatchAnalysis(
			makeFullAnalysisReport({
				metrics: [makeMetric({ path: 'notes/A.md', pageRank: 0.42, betweenness: 0.17 })],
			}),
		);
		openAnalysisTab(harness);

		const row = harness.container.querySelector('.sgh-analysis-row');
		expect(row?.querySelector('td[data-field="pageRank"]')?.textContent).toBe('0.42');
		expect(row?.querySelector('td[data-field="betweenness"]')?.textContent).toBe('0.17');
	});

	it('falls back to the detection report metrics and renders the dash for absent values', () => {
		const harness = createHarness();
		harness.dispatch({ ...makeReport([]), metrics: [makeMetric({ path: 'notes/B.md' })] });
		openAnalysisTab(harness);

		const row = harness.container.querySelector('.sgh-analysis-row');
		expect(row?.querySelector('td[data-field="path"]')?.textContent).toBe('notes/B.md');
		expect(row?.querySelector('td[data-field="pageRank"]')?.textContent).toBe('\u2014');
		expect(row?.querySelector('td[data-field="betweenness"]')?.textContent).toBe('\u2014');
	});

	it('states completeness from the analysis report flag, not from the metric count', () => {
		const harness = createHarness();
		const metrics = [makeMetric()];
		const summary = { ...makeFullAnalysisReport().summary, notes: 10 };
		harness.dispatchAnalysis(
			makeFullAnalysisReport({ summary, metrics, truncated: { metrics: true } }),
		);
		openAnalysisTab(harness);
		const notice = () => harness.container.querySelector('.sgh-analysis-truncated');
		expect(notice()?.textContent).toContain('Showing 1 of 10 notes');

		// The report says the list is complete: the shorter-than-notes count must not override it.
		harness.dispatchAnalysis(
			makeFullAnalysisReport({ summary, metrics, truncated: { metrics: false } }),
		);
		expect(notice()).toBeNull();
	});

	it('names the ranking methods and the authority count beside the table', () => {
		const harness = createHarness();
		const base = makeFullAnalysisReport();
		harness.dispatchAnalysis(
			makeFullAnalysisReport({
				summary: {
					...base.summary,
					pageRankMethod: 'degree-fallback',
					betweennessMethod: 'sampled(64)',
					authorityCount: 3,
				},
			}),
		);
		openAnalysisTab(harness);

		const line = harness.container.querySelector('.sgh-analysis-methods');
		expect(line?.textContent).toContain('degree-fallback');
		expect(line?.textContent).toContain('sampled(64)');
		expect(line?.textContent).toContain('3');
	});

	it('renders no methods line before an analysis report arrives', () => {
		const harness = createHarness();
		harness.dispatch(makeReport([]));
		openAnalysisTab(harness);

		expect(harness.container.querySelector('.sgh-analysis-methods')).toBeNull();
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
	const onExport = vi.fn<(format: DashboardExportFormat, snapshot: DetectionReport | null) => void>();
	const view = new DashboardView(leaf, {
		createStore: () => {
			const store = new DashboardStore({ reports, getLastReport: () => lastReport });
			createdStores.push(store);
			return store;
		},
		onRepair: vi.fn<(finding: Finding) => void>(),
		onApplyAll: vi.fn<(selectedIds: readonly string[]) => void>(),
		onIgnore: vi.fn<(finding: Finding) => void>(),
		onExport,
	});
	return {
		app,
		leaf,
		view,
		createdStores,
		onExport,
		dispatch(report: DetectionReport): void {
			lastReport = report;
			reports.dispatchEvent(new CustomEvent(DETECTION_REPORT_EVENT, { detail: report }));
			flushSync();
		},
	};
}

describe('dashboard lifecycle', () => {
	it('names the leaf in the workspace tab title', () => {
		const harness = createViewHarness();
		expect(harness.view.getDisplayText()).toBe('Healing dashboard');
		expect(harness.view.getViewType()).toBe(DASHBOARD_VIEW_TYPE);
	});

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

	it('disposes the just-created store when mount throws during onOpen', async () => {
		const app = App.createConfigured__({ files: {} });
		const reports = new EventTarget();
		const broken = new DashboardStore({ reports, getLastReport: () => null });
		// A store whose first template read throws, so Svelte mount fails; reads
		// succeed again afterwards so a leaked subscription would visibly apply.
		let mountFails = true;
		let healthValue: DetectionReport['health'] | null = null;
		Object.defineProperty(broken, 'health', {
			configurable: true,
			get(): DetectionReport['health'] | null {
				if (mountFails) throw new Error('mount boom');
				return healthValue;
			},
			set(value: DetectionReport['health'] | null): void {
				healthValue = value;
			},
		});
		const view = new DashboardView(new MockLeaf(app), {
			createStore: () => broken,
			onRepair: () => undefined,
			onApplyAll: () => undefined,
			onIgnore: () => undefined,
		});
		await expect(view.onOpen()).rejects.toThrow('mount boom');
		mountFails = false;
		const before = broken.version;
		reports.dispatchEvent(
			new CustomEvent(DETECTION_REPORT_EVENT, { detail: makeReport([makeFinding()]) }),
		);
		// Disposed on the failure path: the leaked subscription must not apply.
		expect(broken.version).toBe(before);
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

	it('a dashboard opened before the pipeline exists still receives later reports through the stable bus', async () => {
		const app = App.createConfigured__({ files: {} });
		const plugin = new SemanticGraphHealerPlugin(app, createManifest());
		const registerSpy = vi.spyOn(plugin, 'registerView');
		await plugin.onload();
		const factory = registerSpy.mock.calls.find(([type]) => type === DASHBOARD_VIEW_TYPE)?.[1];
		expect(factory).toBeDefined();
		// The detection service does not exist yet (the pipeline is deferred to
		// layout-ready); the view must subscribe to the plugin-owned bus that
		// exists from the start, not to a throwaway fallback target.
		const view = (factory as (leaf: WorkspaceLeaf) => DashboardView)(new MockLeaf(app));
		await view.onOpen();
		const bus = (plugin as unknown as { reportBus?: EventTarget }).reportBus;
		expect(bus).toBeInstanceOf(EventTarget);
		bus?.dispatchEvent(
			new CustomEvent(DETECTION_REPORT_EVENT, {
				detail: makeReport([makeFinding({ id: 'early-open' })]),
			}),
		);
		flushSync();
		expect(view.contentEl.querySelectorAll('.sgh-finding-row')).toHaveLength(1);
		await view.onClose();
	});
});

/** Sets a control's value and fires the given event type, then flushes Svelte. */
function setControlValue(control: HTMLInputElement | HTMLSelectElement, value: string, type: string): void {
	control.value = value;
	control.dispatchEvent(new Event(type, { bubbles: true }));
	flushSync();
}

describe('dashboard filters and row actions', () => {
	it('lists all plus every detector option in the kind select and narrows rows per named kind', () => {
		const harness = createHarness();
		harness.dispatch(
			makeReport([
				makeFinding({ id: 'iso', kind: 'isolated-cluster', explanation: 'cluster text' }),
				makeFinding({ id: 'dev', kind: 'structural-deviation', explanation: 'deviation text' }),
				makeFinding({ id: 'brk', kind: 'broken-link', explanation: 'broken text' }),
				makeFinding({ id: 'orph', kind: 'orphan', explanation: 'orphan text' }),
			]),
		);
		const select = harness.container.querySelector<HTMLSelectElement>('.sgh-dashboard-kind-filter');
		expect(select).not.toBeNull();
		const optionValues = Array.from(select?.querySelectorAll('option') ?? []).map((o) => o.value);
		expect(optionValues).toEqual(['all', ...DETECTOR_FILTER_OPTIONS]);

		const rowKinds = () =>
			Array.from(harness.container.querySelectorAll('.sgh-finding-kind')).map((el) => el.textContent);
		for (const kind of ['isolated-cluster', 'structural-deviation', 'broken-link']) {
			setControlValue(select as HTMLSelectElement, kind, 'change');
			expect(rowKinds()).toEqual([kind]);
		}
	});

	it('narrows rows by confidence and text inputs and Reset restores the full list and defaults', () => {
		const harness = createHarness();
		harness.dispatch(
			makeReport([
				makeFinding({ id: 'hi', confidence: 0.95, explanation: 'alpha finding' }),
				makeFinding({ id: 'lo', confidence: 0.2, explanation: 'alpha finding' }),
				makeFinding({ id: 'mid', confidence: 0.9, explanation: 'beta finding' }),
			]),
		);
		const rows = () => harness.container.querySelectorAll('.sgh-finding-row');
		const confidence = harness.container.querySelector<HTMLInputElement>('.sgh-dashboard-confidence-filter');
		const query = harness.container.querySelector<HTMLInputElement>('.sgh-dashboard-query-filter');
		expect(confidence).not.toBeNull();
		expect(query).not.toBeNull();

		setControlValue(confidence as HTMLInputElement, '0.9', 'input');
		expect(rows()).toHaveLength(2);
		setControlValue(query as HTMLInputElement, 'ALPHA', 'input');
		expect(rows()).toHaveLength(1);
		expect(harness.container.textContent).toContain('alpha finding');

		const reset = harness.container.querySelector<HTMLButtonElement>('.sgh-dashboard-reset');
		reset?.click();
		flushSync();
		expect(rows()).toHaveLength(3);
		expect((query as HTMLInputElement).value).toBe('');
		expect(Number((confidence as HTMLInputElement).value)).toBe(0);
		const select = harness.container.querySelector<HTMLSelectElement>('.sgh-dashboard-kind-filter');
		expect(select?.value).toBe('all');
	});

	it('checking a row selection checkbox records the id in the store without repair or ignore callbacks', () => {
		const harness = createHarness();
		const finding = makeFinding({ id: 'selectable', notes: ['notes/A.md', 'notes/B.md'] });
		harness.dispatch(makeReport([finding]));

		const checkbox = harness.container.querySelector<HTMLInputElement>('.sgh-finding-select');
		expect(checkbox).not.toBeNull();
		checkbox?.click();
		flushSync();

		expect([...harness.store.selectedIds]).toEqual(['selectable']);
		expect(harness.onRepair).not.toHaveBeenCalled();
		expect(harness.onIgnore).not.toHaveBeenCalled();
	});

	it('Apply All passes exactly the selected ids, and an empty array when nothing is selected', () => {
		const harness = createHarness();
		harness.dispatch(
			makeReport([
				makeFinding({ id: 'sel-a' }),
				makeFinding({ id: 'sel-b' }),
				makeFinding({ id: 'unsel' }),
			]),
		);
		const applyAll = harness.container.querySelector<HTMLButtonElement>('.sgh-dashboard-apply-all');
		expect(applyAll).not.toBeNull();
		applyAll?.click();
		expect(harness.onApplyAll).toHaveBeenCalledTimes(1);
		expect(harness.onApplyAll).toHaveBeenCalledWith([]);

		const checkboxes = harness.container.querySelectorAll<HTMLInputElement>('.sgh-finding-select');
		checkboxes[0]?.click();
		checkboxes[1]?.click();
		flushSync();
		applyAll?.click();
		expect(harness.onApplyAll).toHaveBeenCalledTimes(2);
		const passed = harness.onApplyAll.mock.calls[1]?.[0] ?? [];
		expect([...passed].sort()).toEqual(['sel-a', 'sel-b']);
		expect(passed).toHaveLength(2);
	});

	it('Ignore button invokes onIgnore exactly once with the clicked finding', () => {
		const harness = createHarness();
		const finding = makeFinding({ id: 'ignorable', notes: ['notes/A.md', 'notes/B.md'] });
		harness.dispatch(makeReport([finding]));

		const button = harness.container.querySelector<HTMLButtonElement>('.sgh-finding-ignore');
		expect(button).not.toBeNull();
		button?.click();

		expect(harness.onIgnore).toHaveBeenCalledTimes(1);
		expect(harness.onIgnore).toHaveBeenCalledWith(finding);
	});

	it('renders per-item batch state text from repair and progress events', () => {
		const harness = createHarness();
		harness.dispatch(makeReport([makeFinding({ id: 'watched' })]));

		const progress: BatchProgressDetail = {
			batchId: 'batch-9',
			planId: 'plan-9',
			phase: 'written',
			path: 'notes/A.md',
			state: 'applied',
		};
		const report: BatchReport = {
			batchId: 'batch-9',
			state: 'partial',
			files: [
				{ path: 'notes/A.md', outcome: 'written' },
				{ path: 'notes/B.md', outcome: 'restored' },
				{ path: 'notes/C.md', outcome: 'rolled-back' },
				{ path: 'notes/D.md', outcome: 'already-restored' },
				{ path: 'notes/E.md', outcome: 'conflict' },
				{ path: 'notes/F.md', outcome: 'not-written' },
			],
		};
		harness.reports.dispatchEvent(new CustomEvent(BATCH_PROGRESS_EVENT, { detail: progress }));
		harness.reports.dispatchEvent(new CustomEvent(REPAIR_REPORT_EVENT, { detail: report }));
		flushSync();

		const line = harness.container.querySelector('.sgh-dashboard-batch-state');
		expect(line?.textContent).toContain('1 applied');
		// Restored-family outcomes (an undo!) are reported as restored, never failed.
		expect(line?.textContent).toContain('3 restored');
		expect(line?.textContent).toContain('2 failed');
		expect(line?.textContent).toContain('partial');
		// No fabricated skipped/pending counts: BatchReport does not carry them.
		expect(line?.textContent).not.toContain('skipped');
		expect(line?.textContent).not.toContain('pending');
	});

	it('treats a hostile query string as literal text with no markup created', () => {
		const harness = createHarness();
		harness.dispatch(makeReport([makeFinding({ id: 'calm' })]));
		const query = harness.container.querySelector<HTMLInputElement>('.sgh-dashboard-query-filter');
		setControlValue(query as HTMLInputElement, '<img src=x onerror="alert(1)">', 'input');

		expect(harness.container.querySelectorAll('img')).toHaveLength(0);
		expect(harness.container.querySelectorAll('.sgh-finding-row')).toHaveLength(0);
	});
});

describe('dashboard scope and ignore helpers', () => {
	const supported = new Set<SuggestionKind>(['reconnect-orphan']);

	it('scopeApplyAllInputs maps every supported finding for an empty selection and only selected findings otherwise', () => {
		const report = makeReport([
			makeFinding({ id: 'sup-1', suggestion: { kind: 'reconnect-orphan', payload: {} } }),
			makeFinding({ id: 'sup-2', suggestion: { kind: 'reconnect-orphan', payload: {} } }),
			makeFinding({ id: 'unsup', suggestion: { kind: 'merge-cluster', payload: {} } }),
		]);

		const all = scopeApplyAllInputs(report, [], supported);
		expect(all.map((input) => input.finding?.id)).toEqual(['sup-1', 'sup-2']);

		const scoped = scopeApplyAllInputs(report, ['sup-2', 'unsup', 'missing-id'], supported);
		// The unsupported-kind selected finding reaches prepareBatch (skipped there
		// with its typed reason) instead of vanishing; unknown ids are ignored.
		expect(scoped.map((input) => input.finding?.id)).toEqual(['sup-2', 'unsup']);
		expect(scoped.map((input) => input.suggestion.kind)).toEqual(['reconnect-orphan', 'merge-cluster']);
	});

	it('ignorePairForFinding derives the canonical pair or a typed skip without throwing', () => {
		const two = makeFinding({ notes: ['notes/B.md', 'notes/A.md', 'notes/C.md'] });
		expect(ignorePairForFinding(two)).toEqual({
			skipped: false,
			pair: ['notes/A.md', 'notes/B.md'],
		});

		const single = makeFinding({ notes: ['notes/only.md'] });
		expect(ignorePairForFinding(single)).toEqual({ skipped: true, reason: 'fewer-than-two-notes' });

		const self = makeFinding({ notes: ['notes/same.md', 'notes/same.md'] });
		expect(ignorePairForFinding(self)).toEqual({ skipped: true, reason: 'self-pair' });

		const empty = makeFinding({ notes: ['', 'notes/A.md'] });
		expect(ignorePairForFinding(empty)).toEqual({ skipped: true, reason: 'empty-path' });

		// A path containing the join separator must survive as a whole side:
		// the pair is kept as a tuple, never recovered by splitting `a|b`.
		const piped = makeFinding({ notes: ['notes/c.md', 'notes/a|b.md'] });
		expect(ignorePairForFinding(piped)).toEqual({
			skipped: false,
			pair: ['notes/a|b.md', 'notes/c.md'],
		});
	});
});

/** Fixed injected export clock: 2026-12-15 in UTC. */
const EXPORT_NOW_MS = Date.UTC(2026, 11, 15, 9, 0, 0);

interface ExportFake {
	deps: DashboardExportDeps;
	calls: { exists: string[]; create: string[]; createFolder: string[] };
	folders: Set<string>;
	files: Map<string, string>;
	messages: string[];
}

function makeExportFake(createError: Error | null = null): ExportFake {
	const calls = { exists: [] as string[], create: [] as string[], createFolder: [] as string[] };
	const folders = new Set<string>();
	const files = new Map<string, string>();
	const messages: string[] = [];
	const deps: DashboardExportDeps = {
		write: {
			exists: (path: string) => {
				calls.exists.push(path);
				return Promise.resolve(folders.has(path) || files.has(path));
			},
			create: (path: string, data: string) => {
				calls.create.push(path);
				if (createError !== null) throw createError;
				files.set(path, data);
				return Promise.resolve(undefined);
			},
			createFolder: (path: string) => {
				calls.createFolder.push(path);
				folders.add(path);
				return Promise.resolve(undefined);
			},
			now: () => EXPORT_NOW_MS,
		},
		folderSetting: () => 'Reports/2026',
		notify: (message: string) => {
			messages.push(message);
		},
	};
	return { deps, calls, folders, files, messages };
}

describe('dashboard export trigger', () => {
	it('renders four named export buttons and clicking CSV invokes onExport exactly once with csv', () => {
		const harness = createHarness();
		harness.dispatch(makeReport([makeFinding({ id: 'exp-1' })]));

		const buttons = Array.from(
			harness.container.querySelectorAll<HTMLButtonElement>('.sgh-dashboard-export'),
		);
		// Scalar assertion on purpose: vitest's multi-line array diff is not parseable TAP.
		expect(buttons.map((button) => button.textContent?.trim()).join(',')).toBe(
			'CSV,JSON,Markdown,Health report',
		);
		const csv = buttons.find((button) => button.dataset['exportFormat'] === 'csv');
		expect(csv).toBeDefined();
		csv?.click();

		expect(harness.onExport).toHaveBeenCalledTimes(1);
		expect(harness.onExport).toHaveBeenCalledWith('csv');
	});

	it('the view host passes the live store snapshot at click time to onExport', async () => {
		const harness = createViewHarness();
		await harness.view.onOpen();
		const report = makeReport([makeFinding({ id: 'live-snapshot' })]);
		harness.dispatch(report);

		const csv = harness.view.contentEl.querySelector<HTMLButtonElement>(
			'.sgh-dashboard-export[data-export-format="csv"]',
		);
		expect(csv).not.toBeNull();
		csv?.click();

		expect(harness.onExport).toHaveBeenCalledTimes(1);
		expect(harness.onExport.mock.calls[0]?.[0]).toBe('csv');
		expect(harness.onExport.mock.calls[0]?.[1]).toBe(report);
		await harness.view.onClose();
	});

	it('with no report loaded the wired handler returns a typed nothing-to-export failure and performs zero adapter calls', async () => {
		const fake = makeExportFake();
		const outcome = await runDashboardExport('csv', null, fake.deps);

		expect(outcome).toEqual({ ok: false, error: { kind: 'nothing-to-export' } });
		expect(fake.calls.exists).toEqual([]);
		expect(fake.calls.create).toEqual([]);
		expect(fake.calls.createFolder).toEqual([]);
		expect(fake.messages).toHaveLength(1);
		expect(fake.messages[0]).toContain('nothing-to-export');
	});

	it('with a fixture report the wired handler builds CSV from the snapshot and writes the dated filename under the settings folder', async () => {
		const fake = makeExportFake();
		const report = makeReport([
			makeFinding({ id: 'exp-fixture', explanation: 'Export me please' }),
		]);
		const outcome = await runDashboardExport('csv', report, fake.deps);

		const path = 'Reports/2026/sgh-export-findings-2026-12-15.csv';
		expect(outcome).toEqual({ ok: true, path });
		expect(fake.calls.createFolder).toEqual(['Reports/2026']);
		const content = fake.files.get(path) ?? '';
		expect(content.split('\n')[0]).toBe('id,kind,confidence,notes,explanation,suggestionKind');
		expect(content).toContain('exp-fixture');
		expect(content).toContain('Export me please');
		expect(fake.messages).toEqual([`Export saved to ${path}`]);
	});

	it('a throwing builder becomes one typed build-failed Notice with zero adapter calls', async () => {
		const fake = makeExportFake();
		// An invalid injected clock makes the Markdown builder throw a RangeError
		// from Date#toISOString; the handler must map it, never reject unhandled.
		fake.deps.write.now = () => Number.NaN;
		const report = makeReport([makeFinding({ id: 'exp-build-boom' })]);
		const outcome = await runDashboardExport('markdown', report, fake.deps);

		expect(outcome).toEqual({ ok: false, error: { kind: 'build-failed' } });
		expect(fake.calls.exists).toEqual([]);
		expect(fake.calls.create).toEqual([]);
		expect(fake.calls.createFolder).toEqual([]);
		expect(fake.messages).toHaveLength(1);
		expect(fake.messages[0]).toContain('build-failed');
		expect(fake.messages[0]).not.toContain('Invalid time value');
	});

	it('a writer failure surfaces as exactly one typed Notice line with path and kind and no raw error text', async () => {
		const fake = makeExportFake(new Error('raw adapter boom secret'));
		const report = makeReport([makeFinding({ id: 'exp-race' })]);
		const outcome = await runDashboardExport('csv', report, fake.deps);

		expect(outcome.ok).toBe(false);
		if (!outcome.ok) expect(outcome.error.kind).toBe('create_failed');
		expect(fake.messages).toHaveLength(1);
		expect(fake.messages[0]).toContain('create_failed');
		expect(fake.messages[0]).toContain('sgh-export-findings-2026-12-15.csv');
		expect(fake.messages[0]).not.toContain('raw adapter boom secret');
	});
});

describe('dashboard toolbar controls', () => {
	it('routes every export button to onExport in order', () => {
		const harness = createHarness();
		harness.dispatch(makeReport([makeFinding()]));
		for (const format of ['csv', 'json', 'markdown', 'health']) {
			harness.container
				.querySelector<HTMLButtonElement>(`.sgh-dashboard-export[data-export-format="${format}"]`)
				?.click();
		}
		expect(harness.onExport.mock.calls.map(([format]) => format)).toEqual([
			'csv',
			'json',
			'markdown',
			'health',
		]);
	});

	it('the default export handler is a no-op, not a crash', () => {
		const container = createDiv();
		document.body.appendChild(container);
		const store = new DashboardStore({ reports: new EventTarget(), getLastReport: () => null });
		const component = mount(Dashboard, {
			target: container,
			props: {
				store,
				onRepair: vi.fn<(finding: Finding) => void>(),
				onApplyAll: vi.fn<(ids: readonly string[]) => void>(),
				onIgnore: vi.fn<(finding: Finding) => void>(),
			},
		});
		flushSync();
		try {
			const button = container.querySelector<HTMLButtonElement>(
				'.sgh-dashboard-export[data-export-format="csv"]',
			);
			expect(button).not.toBeNull();
			expect(() => button?.click()).not.toThrow();
		} finally {
			flushSync(() => {
				void unmount(component);
			});
			store.dispose();
			container.remove();
		}
	});

	it('switches tabs through the tab buttons and marks the active one', () => {
		const harness = createHarness();
		harness.dispatch(makeReport([makeFinding()]));
		for (const tab of ['analysis', 'reasoning', 'findings']) {
			harness.container.querySelector<HTMLButtonElement>(`[data-tab="${tab}"]`)?.click();
			flushSync();
			expect(
				harness.container.querySelector(`[data-tab="${tab}"]`)?.getAttribute('aria-selected'),
			).toBe('true');
		}
	});

	it('renders the in-flight batch progress line while no repair report has arrived', () => {
		const harness = createHarness();
		harness.dispatch(makeReport([makeFinding()]));
		const progress: BatchProgressDetail = {
			batchId: 'batch-10',
			planId: 'plan-10',
			phase: 'written',
			path: 'notes/A.md',
			state: 'applied',
		};
		harness.reports.dispatchEvent(new CustomEvent(BATCH_PROGRESS_EVENT, { detail: progress }));
		flushSync();
		const line = harness.container.querySelector('.sgh-dashboard-batch-state');
		expect(line?.textContent).toContain('Batch written');
		expect(line?.textContent).toContain('applied');
	});
});
