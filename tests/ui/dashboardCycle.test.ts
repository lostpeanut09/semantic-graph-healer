import { App } from 'obsidian';
import { flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
	DetectionReport,
	Finding,
	TopologicalMetricRecord,
} from '../../src/core/detection/types';
import { DETECTION_REPORT_EVENT } from '../../src/services/detectionService';
import SemanticGraphHealerPlugin, {
	runDashboardExport,
	type DashboardExportDeps,
} from '../../src/main';
import {
	applySettingsProfile,
	markOnboardingCompleted,
	setProfileExportFolder,
	type SettingsProfileDeps,
} from '../../src/settings';
import { DEFAULT_SETTINGS, parseJsonSafe, settingsSchema } from '../../src/types';
import Dashboard from '../../src/ui/Dashboard.svelte';
import { DashboardStore } from '../../src/ui/dashboardStore.svelte';
import { OnboardingModal, persistOnboardingDecision } from '../../src/ui/onboardingModal';
import { ROW_HEIGHT } from '../../src/ui/virtualList';

/**
 * The composed dashboard cycle (SC5 machine legs): one mounted Dashboard over
 * the real store carries a 1,200-finding report through filtering, windowing,
 * keyboard focus, row actions, selection-scoped Apply All, the reasoning
 * empty state, the graph popup, the analysis tab, a CSV export write, and the
 * onboarding persistence seam - every leg driven through real DOM events and
 * store dispatches, asserted in sequence.
 */

const LOCKED_RATIONALE =
	'Tribunal rationale unavailable until the semantic and AI layer is available.';
const EXPORT_NOW_MS = Date.UTC(2026, 11, 15, 9, 0, 0);
const EXPORT_FOLDER = 'Reports/2026';
const BASE_EXPORT_PATH = `${EXPORT_FOLDER}/sgh-export-findings-2026-12-15.csv`;
const COLLIDED_EXPORT_PATH = `${EXPORT_FOLDER}/sgh-export-findings-2026-12-15-2.csv`;

const CYCLE_KINDS = ['isolated-cluster', 'structural-deviation', 'broken-link', 'orphan'] as const;

function makeFinding(index: number): Finding {
	const kind = CYCLE_KINDS[index % CYCLE_KINDS.length] ?? 'orphan';
	const notes = index === 4 ? ['notes/A.md', 'notes/B.md'] : [`notes/N${index}.md`];
	return {
		id: `cycle-${index}`,
		kind,
		confidence: 0.9,
		notes,
		explanation: `Cycle explanation ${index}`,
		suggestion: { kind: 'reconnect-orphan', payload: { note: notes[0] ?? '' } },
	};
}

function makeReport(findings: readonly Finding[]): DetectionReport {
	const metrics: TopologicalMetricRecord[] = [
		{ path: 'notes/A.md', inDegree: 2, outDegree: 3, degree: 5, community: 4, pageRank: 0.5 },
		{ path: 'notes/B.md', inDegree: 1, outDegree: 1, degree: 2, community: null },
	];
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
			notes: 1200,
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
		graph: { nodes: 1200, edges: 2, unresolved: 0 },
		factCoverage: { notesWithFacts: 1200, totalNotes: 1200 },
		detectorErrors: [],
	};
}

interface ExportFake {
	deps: DashboardExportDeps;
	files: Map<string, string>;
	messages: string[];
}

function makeExportFake(): ExportFake {
	const folders = new Set<string>();
	const files = new Map<string, string>([[BASE_EXPORT_PATH, 'original']]);
	const messages: string[] = [];
	const deps: DashboardExportDeps = {
		write: {
			exists: (path: string) => Promise.resolve(folders.has(path) || files.has(path)),
			create: (path: string, data: string) => {
				files.set(path, data);
				return Promise.resolve(undefined);
			},
			createFolder: (path: string) => {
				folders.add(path);
				return Promise.resolve(undefined);
			},
			now: () => EXPORT_NOW_MS,
		},
		folderSetting: () => EXPORT_FOLDER,
		notify: (message: string) => {
			messages.push(message);
		},
	};
	return { deps, files, messages };
}

interface CycleHarness {
	container: HTMLElement;
	store: DashboardStore;
	component: ReturnType<typeof mount>;
	onRepair: ReturnType<typeof vi.fn<(finding: Finding) => void>>;
	onApplyAll: ReturnType<typeof vi.fn<(selectedIds: readonly string[]) => void>>;
	onIgnore: ReturnType<typeof vi.fn<(finding: Finding) => void>>;
	exportFake: ExportFake;
	dispatch(report: DetectionReport): void;
	rows(): HTMLElement[];
	rowById(id: string): HTMLElement | undefined;
	activeRowId(): string | undefined;
	keydown(key: string): void;
	clickByText(text: string): void;
}

const cleanups: Array<() => void> = [];

function buttonByText(root: HTMLElement, text: string): HTMLButtonElement | undefined {
	return Array.from(root.querySelectorAll<HTMLButtonElement>('button')).find(
		(button) => button.textContent?.trim() === text,
	);
}

function createHarness(): CycleHarness {
	const container = createDiv();
	document.body.appendChild(container);
	const reports = new EventTarget();
	const store = new DashboardStore({ reports, getLastReport: () => null });
	const onRepair = vi.fn<(finding: Finding) => void>();
	const onApplyAll = vi.fn<(selectedIds: readonly string[]) => void>();
	const onIgnore = vi.fn<(finding: Finding) => void>();
	const exportFake = makeExportFake();
	const component = mount(Dashboard, {
		target: container,
		props: {
			store,
			onRepair,
			onApplyAll,
			onIgnore,
			onExport: (format: Parameters<typeof runDashboardExport>[0]) => {
				void runDashboardExport(format, store.report, exportFake.deps);
			},
			viewportHeightOverride: 440,
		},
	});
	const harness: CycleHarness = {
		container,
		store,
		component,
		onRepair,
		onApplyAll,
		onIgnore,
		exportFake,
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
		activeRowId() {
			return (document.activeElement as HTMLElement | null)?.dataset?.findingId;
		},
		keydown(key) {
			const target = document.activeElement;
			if (target === null) throw new Error('no active element to receive keydown');
			target.dispatchEvent(
				new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }),
			);
		},
		clickByText(text) {
			buttonByText(container, text)?.click();
			flushSync();
		},
	};
	cleanups.push(() => {
		flushSync(() => {
			void unmount(component);
		});
		store.dispose();
		container.remove();
	});
	return harness;
}

afterEach(() => {
	while (cleanups.length > 0) cleanups.pop()?.();
	if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
});

describe('dashboard cycle', () => {
	it(
		'runs report, filter, window, keyboard, actions, tabs, popup, export and onboarding in one scenario',
		async () => {
			const findings = Array.from({ length: 1200 }, (_, i) => makeFinding(i));
			const focused = findings[4] as Finding;
			const harness = createHarness();
			harness.dispatch(makeReport(findings));

			// Leg 1 - report + filter by a new-class kind.
			const select = harness.container.querySelector<HTMLSelectElement>(
				'.sgh-dashboard-kind-filter',
			);
			expect(select).not.toBeNull();
			(select as HTMLSelectElement).value = 'isolated-cluster';
			(select as HTMLSelectElement).dispatchEvent(new Event('change', { bubbles: true }));
			flushSync();
			const filteredKinds = Array.from(
				harness.container.querySelectorAll('.sgh-finding-kind'),
			).map((el) => el.textContent);
			expect([...new Set(filteredKinds)].join(',')).toBe('isolated-cluster');
			expect(harness.store.filteredFindings).toHaveLength(300);

			// Leg 2 - windowed rows + keyboard focus travel.
			expect(harness.rows().length).toBeLessThanOrEqual(50);
			expect(harness.rows().length).toBeGreaterThan(0);
			const spacer = harness.container.querySelector<HTMLElement>(
				'.sgh-dashboard-list-spacer',
			);
			expect(spacer?.style.height).toBe(`${300 * ROW_HEIGHT}px`);
			harness.rowById('cycle-0')?.focus();
			expect(harness.activeRowId()).toBe('cycle-0');
			harness.keydown('ArrowDown');
			await vi.waitFor(() => {
				expect(harness.activeRowId()).toBe('cycle-4');
			});
			expect(document.activeElement).not.toBe(document.body);
			expect(document.activeElement).not.toBeNull();

			// Leg 3 - Enter repair, Ignore click, selection-scoped Apply All.
			harness.keydown('Enter');
			await tick();
			flushSync();
			expect(harness.onRepair).toHaveBeenCalledTimes(1);
			expect(harness.onRepair).toHaveBeenCalledWith(focused);

			harness
				.rowById('cycle-4')
				?.querySelector<HTMLButtonElement>('.sgh-finding-ignore')
				?.click();
			flushSync();
			expect(harness.onIgnore).toHaveBeenCalledTimes(1);
			expect(harness.onIgnore).toHaveBeenCalledWith(focused);

			harness
				.rowById('cycle-0')
				?.querySelector<HTMLInputElement>('.sgh-finding-select')
				?.click();
			harness
				.rowById('cycle-4')
				?.querySelector<HTMLInputElement>('.sgh-finding-select')
				?.click();
			flushSync();
			expect([...harness.store.selectedIds].sort().join(',')).toBe('cycle-0,cycle-4');
			harness.container.querySelector<HTMLButtonElement>('.sgh-dashboard-apply-all')?.click();
			flushSync();
			expect(harness.onApplyAll).toHaveBeenCalledTimes(1);
			const scoped = harness.onApplyAll.mock.calls[0]?.[0] ?? [];
			expect(scoped).toHaveLength(2);
			expect([...scoped].sort().join(',')).toBe('cycle-0,cycle-4');

			// Leg 4a - reasoning tab locked empty state for the focused finding.
			harness
				.rowById('cycle-4')
				?.querySelector<HTMLButtonElement>('.sgh-finding-reasoning')
				?.click();
			flushSync();
			expect(
				harness.container
					.querySelector('[data-tab="reasoning"]')
					?.getAttribute('aria-selected'),
			).toBe('true');
			expect(harness.container.querySelector('.sgh-reasoning-shell')?.textContent).toContain(
				LOCKED_RATIONALE,
			);
			harness.container.querySelector<HTMLElement>('[data-tab="findings"]')?.click();
			flushSync();

			// Leg 4b - graph popup for the focused finding's path; Esc returns focus.
			harness
				.rowById('cycle-4')
				?.querySelector<HTMLButtonElement>('.sgh-finding-graph')
				?.click();
			flushSync();
			const popup = harness.container.querySelector<HTMLElement>('.sgh-graph-popup');
			expect(popup).not.toBeNull();
			expect(popup?.querySelector('[data-field="path"]')?.textContent?.trim()).toBe(
				'notes/A.md',
			);
			popup?.dispatchEvent(
				new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
			);
			flushSync();
			await vi.waitFor(() => {
				expect(harness.container.querySelector('.sgh-graph-popup')).toBeNull();
				expect(harness.activeRowId()).toBe('cycle-4');
			});
			expect(document.activeElement).not.toBe(document.body);

			// Leg 4c - analysis tab metric rows with the truncated notice.
			harness.container.querySelector<HTMLElement>('[data-tab="analysis"]')?.click();
			flushSync();
			expect(harness.container.querySelectorAll('.sgh-analysis-row')).toHaveLength(2);
			const notice = harness.container.querySelector('.sgh-analysis-truncated');
			expect(notice).not.toBeNull();
			expect(notice?.textContent).toContain('2');
			expect(notice?.textContent).toContain('1200');
			expect(notice?.textContent?.toLowerCase()).toContain('truncated');
			harness.container.querySelector<HTMLElement>('[data-tab="findings"]')?.click();
			flushSync();

			// Leg 5 - CSV export write, collision-suffixed, content carries the fixture ids.
			harness.container.querySelector<HTMLButtonElement>(
				'.sgh-dashboard-export[data-export-format="csv"]',
			)?.click();
			await vi.waitFor(() => {
				expect(harness.exportFake.files.has(COLLIDED_EXPORT_PATH)).toBe(true);
			});
			expect(harness.exportFake.files.get(BASE_EXPORT_PATH)).toBe('original');
			expect(COLLIDED_EXPORT_PATH).toMatch(
				/^Reports\/2026\/sgh-export-findings-\d{4}-\d{2}-\d{2}-2\.csv$/,
			);
			const written = harness.exportFake.files.get(COLLIDED_EXPORT_PATH) ?? '';
			expect(written.split('\n')[0]).toBe(
				'id,kind,confidence,notes,explanation,suggestionKind',
			);
			expect(written).toContain('cycle-0');
			expect(written).toContain('cycle-4');
			expect(harness.exportFake.messages.join(',')).toBe(
				`Export saved to ${COLLIDED_EXPORT_PATH}`,
			);

			// Leg 6 - onboarding decision persists profile, edited folder, completion in order.
			const oldData = parseJsonSafe({}, settingsSchema, DEFAULT_SETTINGS);
			expect(oldData.profile.active).toBe('balanced');
			expect(oldData.profile.onboardingCompleted).toBe(false);
			expect(oldData.profile.exportFolder).toBe('');

			let savedData: unknown = {};
			const storeDeps: SettingsProfileDeps = {
				settings: parseJsonSafe(savedData, settingsSchema, DEFAULT_SETTINGS),
				loadData: () => Promise.resolve(savedData),
				saveData: (data: unknown) => {
					savedData = data;
					return Promise.resolve(undefined);
				},
			};
			expect(storeDeps.settings?.profile.onboardingCompleted).toBe(false);

			const modal = new OnboardingModal(App.createConfigured__({ files: {} }), {
				records: [
					{ id: 'datacore', state: 'missing', name: 'Datacore', featureLabel: 'queries' },
				],
				missingLabels: ['Install datacore to enable queries'],
				initialProfile: 'balanced',
				exportFolder: '',
			});
			document.body.appendChild(modal.containerEl);
			cleanups.push(() => modal.containerEl.remove());
			const answer = modal.openOnboarding();
			flushSync();
			buttonByText(modal.contentEl, 'Next')?.click();
			flushSync();
			const privacyRadio = Array.from(
				modal.contentEl.querySelectorAll<HTMLInputElement>(
					'.sgh-onboarding-profile-option input',
				),
			).find((input) => input.value === 'privacy');
			expect(privacyRadio).toBeDefined();
			privacyRadio?.click();
			flushSync();
			buttonByText(modal.contentEl, 'Next')?.click();
			flushSync();
			buttonByText(modal.contentEl, 'Next')?.click();
			flushSync();
			const folderInput = modal.contentEl.querySelector<HTMLInputElement>(
				'.sgh-onboarding-export-folder-input',
			);
			expect(folderInput).not.toBeNull();
			if (folderInput) {
				folderInput.value = 'Edited/Exports';
				folderInput.dispatchEvent(new Event('input', { bubbles: true }));
				flushSync();
			}
			buttonByText(modal.contentEl, 'Next')?.click();
			flushSync();
			buttonByText(modal.contentEl, 'Finish')?.click();
			flushSync();
			const decision = await answer;
			expect(decision.decision).toBe('finished');
			if (decision.decision === 'finished') {
				expect(decision.profile).toBe('privacy');
				expect(decision.exportFolder).toBe('Edited/Exports');
			}

			const order: string[] = [];
			await persistOnboardingDecision(
				decision,
				{
					applyProfile: async (profile) => {
						order.push(`apply:${profile}`);
						await applySettingsProfile(storeDeps, profile);
					},
					setExportFolder: async (folder) => {
						order.push(`folder:${folder}`);
						await setProfileExportFolder(storeDeps, folder);
					},
					completeOnboarding: async () => {
						order.push('complete');
						await markOnboardingCompleted(storeDeps, true);
					},
				},
				true,
			);
			// Scalar assertion on purpose: vitest's multi-line array diff is not parseable TAP.
			expect(order.join(',')).toBe('apply:privacy,folder:Edited/Exports,complete');
			expect(storeDeps.settings?.profile.active).toBe('privacy');
			expect(storeDeps.settings?.profile.exportFolder).toBe('Edited/Exports');
			expect(storeDeps.settings?.profile.onboardingCompleted).toBe(true);

			// The cycle stays composed over the real plugin module graph.
			expect(SemanticGraphHealerPlugin).toBeDefined();
		},
		30_000,
	);
});
