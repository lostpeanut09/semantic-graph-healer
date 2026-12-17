/**
 * The cross-view interaction contract: one leaf-reuse helper shared by every
 * view-opening command, the optional "show in 3D" row action threaded through
 * the dashboard's deps, and the bounded open-3D command. No GPU, no Obsidian
 * runtime: leaves and workspaces are structural fakes.
 */
import { App, WorkspaceLeaf } from 'obsidian';
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DetectionReport, Finding } from '../../../src/core/detection/types';
import { buildOpen3dCommand } from '../../../src/commands';
import SemanticGraphHealerPlugin from '../../../src/main';
import { DETECTION_REPORT_EVENT } from '../../../src/services/detectionService';
import { View3d, VIEW3D_VIEW_TYPE } from '../../../src/ui/3d/view3d';
import Dashboard from '../../../src/ui/Dashboard.svelte';
import { DashboardStore } from '../../../src/ui/dashboardStore.svelte';
import {
	DASHBOARD_VIEW_TYPE,
	DashboardView,
	type DashboardViewDeps,
} from '../../../src/ui/dashboardView';
import { openViewLeaf, type LeafWorkspace, type ViewLeaf } from '../../../src/ui/openViewLeaf';
import { createManifest } from '../../conftest';

/** One leaf whose setViewState records into the shared call log. */
function makeLeaf(
	name: string,
	calls: string[],
	states: { type: string; active: boolean }[],
): ViewLeaf {
	return {
		setViewState: async (state) => {
			calls.push(`setViewState:${name}`);
			states.push(state);
		},
	};
}

interface FakeOptions {
	existing?: readonly unknown[];
	rightLeaf?: ViewLeaf | null;
	newLeaf?: ViewLeaf;
}

/** A workspace subset that records every call in order. */
function fakeWorkspace(options: FakeOptions = {}) {
	const calls: string[] = [];
	const revealed: unknown[] = [];
	const states: { type: string; active: boolean }[] = [];
	const rightLeaf =
		options.rightLeaf === undefined ? makeLeaf('right', calls, states) : options.rightLeaf;
	const newLeaf = options.newLeaf ?? makeLeaf('new', calls, states);
	const existing = options.existing ?? [];
	const workspace: LeafWorkspace = {
		getLeavesOfType: (type) => {
			calls.push(`getLeavesOfType:${type}`);
			return existing;
		},
		revealLeaf: async (leaf) => {
			calls.push('revealLeaf');
			revealed.push(leaf);
		},
		getRightLeaf: (split) => {
			calls.push(`getRightLeaf:${String(split)}`);
			return rightLeaf;
		},
		getLeaf: (split) => {
			calls.push(`getLeaf:${String(split)}`);
			return newLeaf;
		},
	};
	return { workspace, calls, revealed, states };
}

describe('openViewLeaf', () => {
	it('reveals an existing leaf of the type once and creates nothing', async () => {
		const existingLeaf = { id: 'existing' };
		const { workspace, calls, revealed } = fakeWorkspace({ existing: [existingLeaf] });

		await openViewLeaf(workspace, 'sgh-dashboard');

		expect(calls.join(' ')).toBe('getLeavesOfType:sgh-dashboard revealLeaf');
		expect(revealed).toEqual([existingLeaf]);
	});

	it('prefers the right leaf, activates the view and then reveals it', async () => {
		const { workspace, calls, revealed, states } = fakeWorkspace();

		await openViewLeaf(workspace, 'sgh-dashboard');

		expect(calls).toEqual([
			'getLeavesOfType:sgh-dashboard',
			'getRightLeaf:false',
			'setViewState:right',
			'revealLeaf',
		]);
		expect(states).toEqual([{ type: 'sgh-dashboard', active: true }]);
		expect(revealed).toHaveLength(1);
	});

	it('falls back to a new tab leaf when no right leaf exists', async () => {
		const { workspace, calls, states } = fakeWorkspace({ rightLeaf: null });

		await openViewLeaf(workspace, 'sgh-3d-view');

		expect(calls).toEqual([
			'getLeavesOfType:sgh-3d-view',
			'getRightLeaf:false',
			'getLeaf:true',
			'setViewState:new',
			'revealLeaf',
		]);
		expect(states).toEqual([{ type: 'sgh-3d-view', active: true }]);
	});

	it('propagates a rejecting reveal to the caller', async () => {
		const base = fakeWorkspace();
		const workspace: LeafWorkspace = {
			...base.workspace,
			revealLeaf: async () => {
				throw new Error('reveal boom');
			},
		};

		await expect(openViewLeaf(workspace, 'sgh-dashboard')).rejects.toThrow('reveal boom');
	});
});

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

interface MountedDashboard {
	container: HTMLElement;
	store: DashboardStore;
	dispose(): void;
}

const mountedDashboards: MountedDashboard[] = [];

afterEach(() => {
	for (const harness of mountedDashboards.splice(0)) harness.dispose();
});

function mountDashboard(options: {
	findings: readonly Finding[];
	onShow3d?: (finding: Finding) => void;
}): MountedDashboard {
	const container = document.createElement('div');
	document.body.appendChild(container);
	const reports = new EventTarget();
	const report = makeReport(options.findings);
	const store = new DashboardStore({ reports, getLastReport: () => report });
	const component = mount(Dashboard, {
		target: container,
		props: {
			store,
			onRepair: () => undefined,
			onApplyAll: () => undefined,
			onIgnore: () => undefined,
			...(options.onShow3d === undefined ? {} : { onShow3d: options.onShow3d }),
		},
	});
	flushSync();
	return {
		container,
		store,
		dispose() {
			flushSync(() => {
				void unmount(component);
			});
			store.dispose();
			container.remove();
		},
	};
}

/** The mock leaf is constructed with its app (Obsidian normally creates leaves itself). */
const MockLeaf = WorkspaceLeaf as unknown as new (app: App) => WorkspaceLeaf;

async function mountView(deps: Partial<DashboardViewDeps> = {}) {
	const app = App.createConfigured__({ files: {} });
	const leaf = new MockLeaf(app);
	const reports = new EventTarget();
	const report = makeReport([makeFinding({ id: 'view-row' })]);
	const view = new DashboardView(leaf, {
		createStore: () => new DashboardStore({ reports, getLastReport: () => report }),
		onRepair: () => undefined,
		onApplyAll: () => undefined,
		onIgnore: () => undefined,
		...deps,
	});
	await view.onOpen();
	return view;
}

describe('show in 3D action', () => {
	it('hides the 3D action when the host provides no callback', () => {
		const harness = mountDashboard({ findings: [makeFinding(), makeFinding()] });

		expect(harness.container.querySelectorAll('.sgh-finding-3d')).toHaveLength(0);
	});

	it('shows a 3D action per row and hands the exact finding to the callback once', () => {
		const first = makeFinding({ id: 'first' });
		const second = makeFinding({ id: 'second' });
		const onShow3d = vi.fn<(finding: Finding) => void>();
		const harness = mountDashboard({ findings: [first, second], onShow3d });

		const buttons = Array.from(harness.container.querySelectorAll<HTMLButtonElement>('.sgh-finding-3d'));
		expect(buttons).toHaveLength(2);

		buttons[0]?.click();

		expect(onShow3d).toHaveBeenCalledTimes(1);
		expect(onShow3d).toHaveBeenCalledWith(first);
	});

	it('forwards the 3D callback through the view deps and omits it when absent', async () => {
		const onShow3d = vi.fn<(finding: Finding) => void>();
		const view = await mountView({ onShow3d });
		const button = view.contentEl.querySelector<HTMLButtonElement>('.sgh-finding-3d');
		expect(button).not.toBeNull();
		button?.click();
		expect(onShow3d).toHaveBeenCalledTimes(1);
		await view.onClose();

		const bare = await mountView();
		expect(bare.contentEl.querySelector('.sgh-finding-3d')).toBeNull();
		await bare.onClose();
	});

	it('keeps the roving tabindex contract on the new action', () => {
		const harness = mountDashboard({ findings: [makeFinding(), makeFinding()], onShow3d: () => undefined });
		const buttons = Array.from(harness.container.querySelectorAll<HTMLButtonElement>('.sgh-finding-3d'));

		expect(buttons.map((button) => button.tabIndex)).toEqual([0, -1]);
	});
});

describe('open 3D command', () => {
	it('resolves the open-3D command and bounds a rejecting open', async () => {
		const open = vi.fn<(focusPath?: string) => Promise<void>>().mockResolvedValue(undefined);
		const notify = vi.fn<(message: string) => void>();
		const command = buildOpen3dCommand((path) => open(path), notify);

		expect(command.id).toBe('sgh-open-3d');
		command.callback?.();
		expect(open).toHaveBeenCalledTimes(1);

		const failing = vi
			.fn<(focusPath?: string) => Promise<void>>()
			.mockRejectedValue(new Error('open boom'));
		const failingNotify = vi.fn<(message: string) => void>();
		const failingCommand = buildOpen3dCommand((path) => failing(path), failingNotify);
		failingCommand.callback?.();
		await vi.waitFor(() => {
			expect(failingNotify).toHaveBeenCalledTimes(1);
		});
		expect(failingNotify.mock.calls[0]?.[0]).toContain('3D view failed');
	});

	it('feeds the 3D view through the composite source once it exists', async () => {
		const app = App.createConfigured__({ files: { 'notes/a.md': '# A' } });
		const plugin = new SemanticGraphHealerPlugin(app, createManifest());
		const registerSpy = vi.spyOn(plugin, 'registerView');
		await plugin.onload();
		app.workspace.setLayoutReady__();
		const composite = plugin.integrationSource;
		expect(composite).not.toBeNull();
		if (composite === null) return;
		const factory = registerSpy.mock.calls.find(([type]) => type === VIEW3D_VIEW_TYPE)?.[1];
		const probe = (factory as (leaf: WorkspaceLeaf) => View3d)(new MockLeaf(app));
		const deps = (probe as unknown as { deps: { loadGraphData: () => Promise<unknown> } }).deps;
		const edgesSpy = vi.spyOn(composite, 'edgesForPath');
		await deps.loadGraphData();
		expect(edgesSpy).toHaveBeenCalledWith('notes/a.md');
	});

	it('resolves the metadata source at use time: an early leaf reads the composite once it exists', async () => {
		const app = App.createConfigured__({ files: { 'notes/a.md': '# A' } });
		const plugin = new SemanticGraphHealerPlugin(app, createManifest());
		const registerSpy = vi.spyOn(plugin, 'registerView');
		await plugin.onload();

		// The leaf (and its captured deps) is created while only the native port exists.
		const factory = registerSpy.mock.calls.find(([type]) => type === VIEW3D_VIEW_TYPE)?.[1];
		const probe = (factory as (leaf: WorkspaceLeaf) => View3d)(new MockLeaf(app));
		const deps = (probe as unknown as { deps: { loadGraphData: () => Promise<unknown> } }).deps;

		app.workspace.setLayoutReady__();
		const composite = plugin.integrationSource;
		expect(composite).not.toBeNull();
		if (composite === null) return;
		const edgesSpy = vi.spyOn(composite, 'edgesForPath');
		await deps.loadGraphData();
		expect(edgesSpy).toHaveBeenCalledWith('notes/a.md');
	});

	it('keeps the native metadata source for an early leaf when no composite exists', async () => {
		const app = App.createConfigured__({ files: { 'notes/a.md': '# A' } });
		const plugin = new SemanticGraphHealerPlugin(app, createManifest());
		const registerSpy = vi.spyOn(plugin, 'registerView');
		await plugin.onload();

		const factory = registerSpy.mock.calls.find(([type]) => type === VIEW3D_VIEW_TYPE)?.[1];
		const probe = (factory as (leaf: WorkspaceLeaf) => View3d)(new MockLeaf(app));
		const deps = (probe as unknown as { deps: { loadGraphData: () => Promise<unknown> } }).deps;

		const nativeSpy = vi.spyOn(plugin.metadataSource, 'edgesForPath');
		await deps.loadGraphData();
		expect(nativeSpy).toHaveBeenCalledWith('notes/a.md');
	});

	it('registers the 3D view and reuses its single leaf across command calls', async () => {
		const app = App.createConfigured__({ files: {} });
		const plugin = new SemanticGraphHealerPlugin(app, createManifest());
		const registerSpy = vi.spyOn(plugin, 'registerView');
		const commandSpy = vi.spyOn(plugin, 'addCommand');
		const openSpy = vi.spyOn(View3d.prototype, 'onOpen').mockResolvedValue(undefined);
		await plugin.onload();

		expect(registerSpy).toHaveBeenCalledWith(VIEW3D_VIEW_TYPE, expect.any(Function));
		const factory = registerSpy.mock.calls.find(([type]) => type === VIEW3D_VIEW_TYPE)?.[1];
		expect(factory).toBeDefined();
		const probe = (factory as (leaf: WorkspaceLeaf) => View3d)(new MockLeaf(app));
		expect(probe).toBeInstanceOf(View3d);
		expect(probe.getViewType()).toBe(VIEW3D_VIEW_TYPE);

		const command = commandSpy.mock.calls
			.map(([cmd]) => cmd)
			.find((cmd) => cmd.id === 'sgh-open-3d');
		expect(command).toBeDefined();
		command?.callback?.();
		await vi.waitFor(() => {
			expect(app.workspace.getLeavesOfType(VIEW3D_VIEW_TYPE)).toHaveLength(1);
		});
		command?.callback?.();
		await vi.waitFor(() => {
			expect(app.workspace.getLeavesOfType(VIEW3D_VIEW_TYPE)).toHaveLength(1);
		});
		expect(openSpy).toHaveBeenCalled();
		openSpy.mockRestore();
	});

	it('guards against a leaf holding a non-3D view and logs dashboard open failures', async () => {
		const app = App.createConfigured__({ files: {} });
		const plugin = new SemanticGraphHealerPlugin(app, createManifest());
		const registerSpy = vi.spyOn(plugin, 'registerView');
		const openSpy = vi.spyOn(View3d.prototype, 'onOpen').mockResolvedValue(undefined);
		await plugin.onload();
		const open3d = (plugin as unknown as { open3d?: (focusPath?: string) => Promise<void> })
			.open3d;

		const fakeLeaf = {
			view: { getViewType: () => 'markdown' },
		} as unknown as WorkspaceLeaf;
		const leavesSpy = vi
			.spyOn(app.workspace, 'getLeavesOfType')
			.mockReturnValue([fakeLeaf]);
		const revealSpy = vi
			.spyOn(app.workspace, 'revealLeaf')
			.mockResolvedValue(undefined);
		await expect(open3d?.call(plugin, 'notes/A.md')).resolves.toBeUndefined();
		revealSpy.mockRestore();
		leavesSpy.mockRestore();

		const factory = registerSpy.mock.calls.find(([type]) => type === DASHBOARD_VIEW_TYPE)?.[1];
		expect(factory).toBeDefined();
		const dashboard = (factory as (leaf: WorkspaceLeaf) => DashboardView)(new MockLeaf(app));
		const deps = (dashboard as unknown as { deps: DashboardViewDeps }).deps;
		const fanout = vi
			.spyOn(plugin as unknown as { open3d: () => Promise<void> }, 'open3d')
			.mockRejectedValue(new Error('open boom'));
		const logger = (plugin as unknown as { logger: { warn: (message: string) => void } })
			.logger;
		const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
		deps.onShow3d?.(makeFinding());
		await vi.waitFor(() => {
			expect(logger.warn).toHaveBeenCalled();
		});
		expect(String(warnSpy.mock.calls[0]?.[0])).toContain('3D view failed');
		warnSpy.mockRestore();
		fanout.mockRestore();
		openSpy.mockRestore();
	});

	it('hands the focus path to the view on first open and when already open', async () => {
		const app = App.createConfigured__({ files: {} });
		const plugin = new SemanticGraphHealerPlugin(app, createManifest());
		const openSpy = vi.spyOn(View3d.prototype, 'onOpen').mockResolvedValue(undefined);
		const focusSpy = vi.spyOn(View3d.prototype, 'focusNote');
		await plugin.onload();
		const open3d = (plugin as unknown as { open3d?: (focusPath?: string) => Promise<void> }).open3d;

		expect(open3d).toBeTypeOf('function');
		await open3d?.call(plugin, 'notes/A.md');
		await open3d?.call(plugin, 'notes/B.md');

		expect(focusSpy.mock.calls.map(([path]) => path)).toEqual(['notes/A.md', 'notes/B.md']);
		expect(app.workspace.getLeavesOfType(VIEW3D_VIEW_TYPE)).toHaveLength(1);
		openSpy.mockRestore();
		focusSpy.mockRestore();
	});
});
