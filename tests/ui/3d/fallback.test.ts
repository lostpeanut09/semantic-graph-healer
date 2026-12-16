/**
 * View robustness contract: WebGL absence, a throwing renderer constructor,
 * context loss and pop-out migration all end in a typed plain-text fallback -
 * never a crash - while the dashboard keeps working in the same app.
 */
import { App, WorkspaceLeaf } from 'obsidian';
import { describe, expect, it, vi } from 'vitest';
import { DashboardStore } from '../../../src/ui/dashboardStore.svelte';
import { DashboardView } from '../../../src/ui/dashboardView';
import { loadGraphData } from '../../../src/ui/3d/graphData';
import { View3d } from '../../../src/ui/3d/view3d';
import { openView3d, type View3dDeps } from '../../../src/ui/3d/view3dEntry';
import { probeWebgl } from '../../../src/ui/3d/webglProbe';
import { FakeRendererPort, fakeCanvas } from './fakes';

const MockLeaf = WorkspaceLeaf as unknown as new (app: App) => WorkspaceLeaf;

/** One note, no edges: the smallest graph that mounts. */
function oneNoteLoader() {
	return () =>
		loadGraphData({
			files: () => ['a.md'],
			edgesForPath: () => ({ ok: true, value: [] }),
			chunk: { now: () => 0, yield: async () => undefined },
		});
}

/** A test-controlled RAF pair: callbacks run only when flushed. */
function fakeRaf() {
	let nextId = 1;
	const callbacks = new Map<number, FrameRequestCallback>();
	const cancelled: number[] = [];
	return {
		request: (callback: FrameRequestCallback): number => {
			const id = nextId++;
			callbacks.set(id, callback);
			return id;
		},
		cancel: (id: number): void => {
			cancelled.push(id);
			callbacks.delete(id);
		},
		flush: (): void => {
			const entries = [...callbacks.entries()];
			callbacks.clear();
			for (const [, callback] of entries) callback(0);
		},
		cancelled,
		pending: (): number => callbacks.size,
	};
}

/** Entry deps over one note, a fake renderer and an injected canvas/RAF. */
function entryDeps(overrides: Partial<View3dDeps> = {}): View3dDeps {
	return {
		loadGraphData: oneNoteLoader(),
		getMetrics: () => null,
		createCanvas: () => fakeCanvas('webgl2'),
		createRenderer: (canvas) => new FakeRendererPort(canvas),
		requestFrame: () => 1,
		cancelFrame: () => undefined,
		chunk: { now: () => 0, yield: async () => undefined },
		...overrides,
	};
}

/** A mounted view whose canvas factory answers webgl2 first, then context-less. */
function createMigrationHarness() {
	const app = App.createConfigured__({ files: {} });
	const leaf = new MockLeaf(app);
	const raf = fakeRaf();
	const documents: Document[] = [];
	const renderers: FakeRendererPort[] = [];
	let canvasCalls = 0;
	const deps = entryDeps({
		createCanvas: (document) => {
			documents.push(document);
			canvasCalls += 1;
			return canvasCalls === 1 ? fakeCanvas('webgl2') : fakeCanvas(null);
		},
		createRenderer: (canvas) => {
			const renderer = new FakeRendererPort(canvas);
			renderers.push(renderer);
			return renderer;
		},
		requestFrame: raf.request,
		cancelFrame: raf.cancel,
	});
	return { view: new View3d(leaf, deps), deps, raf, documents, renderers };
}

describe('probeWebgl', () => {
	it('probes in guarded order: throwing getContext, missing getContext, webgl2-only, webgl-only', () => {
		const hostile = {
			getContext: () => {
				throw new Error('hostile canvas');
			},
		};
		expect(probeWebgl(hostile)).toBeNull();
		expect(probeWebgl({})).toBeNull();
		expect(probeWebgl({ getContext: (id) => (id === 'webgl2' ? {} : null) })).toBe('webgl2');
		expect(probeWebgl({ getContext: (id) => (id === 'webgl' ? {} : null) })).toBe('webgl');
	});
});

describe('openView3d fallback', () => {
	it('renders the typed fallback for a context-less canvas: no renderer, no RAF, no-op dispose', async () => {
		const container = createDiv();
		const createRenderer = vi.fn(() => new FakeRendererPort());
		const requestFrame = vi.fn(() => 1);
		const handle = await openView3d(
			container,
			entryDeps({ createCanvas: () => createEl('canvas'), createRenderer, requestFrame }),
		);

		expect(createRenderer).not.toHaveBeenCalled();
		expect(requestFrame).not.toHaveBeenCalled();
		expect(container.textContent).toContain('2D graph dashboard');
		expect(container.querySelector('canvas')).toBeNull();

		// The fallback handle's dispose is a no-op: nothing was acquired.
		expect(() => handle.dispose()).not.toThrow();
		expect(container.textContent).toContain('2D graph dashboard');
	});

	it('catches a renderer factory that throws after the probe passed', async () => {
		const container = createDiv();
		const createRenderer = vi.fn(() => {
			throw new Error('context creation race');
		});
		const handle = await openView3d(
			container,
			entryDeps({ createCanvas: () => fakeCanvas('webgl2'), createRenderer }),
		);

		expect(createRenderer).toHaveBeenCalledTimes(1);
		expect(container.textContent).toContain('2D graph dashboard');
		expect(container.querySelector('canvas')).toBeNull();
		expect(() => handle.dispose()).not.toThrow();
	});

	it('tears down on webglcontextlost: renderer disposed, context loss requested, canvas replaced, RAF gone', async () => {
		const container = createDiv();
		const raf = fakeRaf();
		const renderers: FakeRendererPort[] = [];
		const handle = await openView3d(
			container,
			entryDeps({
				createCanvas: () => fakeCanvas('webgl2'),
				createRenderer: (canvas) => {
					const renderer = new FakeRendererPort(canvas);
					renderers.push(renderer);
					return renderer;
				},
				requestFrame: raf.request,
				cancelFrame: raf.cancel,
			}),
		);

		const canvas = container.querySelector('canvas');
		expect(canvas).not.toBeNull();
		expect(raf.pending()).toBe(1);

		canvas!.dispatchEvent(new Event('webglcontextlost'));

		expect(renderers[0]!.disposes).toBe(1);
		expect(renderers[0]!.contextLosses).toBe(1);
		expect(raf.pending()).toBe(0);
		expect(container.querySelector('canvas')).toBeNull();
		expect(container.textContent).toContain('2D graph dashboard');

		// Idempotent after the loss: the handle's dispose is a no-op.
		expect(() => handle.dispose()).not.toThrow();
		expect(renderers[0]!.disposes).toBe(1);
	});
});

describe('fallback isolation', () => {
	it('still mounts the dashboard in the same app after the 3D view fell back', async () => {
		const app = App.createConfigured__({ files: {} });
		const leaf = new MockLeaf(app);
		const container = createDiv();
		const handle = await openView3d(
			container,
			entryDeps({ createCanvas: () => fakeCanvas(null) }),
		);
		expect(container.textContent).toContain('2D graph dashboard');

		const dashboardLeaf = new MockLeaf(app);
		const reports = new EventTarget();
		const dashboard = new DashboardView(dashboardLeaf, {
			createStore: () => new DashboardStore({ reports, getLastReport: () => null }),
			onRepair: () => undefined,
			onApplyAll: () => undefined,
			onIgnore: () => undefined,
		});
		await dashboard.onOpen();
		expect(dashboard.contentEl.querySelectorAll('.sgh-dashboard')).toHaveLength(1);
		await dashboard.onClose();
		handle.dispose();
	});
});

describe('window migration', () => {
	it('reopens against the migrated window document and falls back when it has no context', async () => {
		const harness = createMigrationHarness();
		await harness.view.onOpen();
		expect(harness.renderers).toHaveLength(1);
		expect(harness.renderers[0]!.renders).toHaveLength(1);

		const migrated = {
			document: document.implementation.createHTMLDocument('popout'),
		} as unknown as Window;
		await harness.view.handleWindowMigrated(migrated);

		expect(harness.documents[1]).toBe(migrated.document);
		expect(harness.renderers).toHaveLength(1);
		expect(harness.renderers[0]!.disposes).toBe(1);
		expect(harness.raf.pending()).toBe(0);
		expect(harness.view.contentEl.textContent).toContain('2D graph dashboard');

		await harness.view.onClose();
		expect(harness.view.contentEl.childElementCount).toBe(0);
	});

	it('ignores migration after close: no canvas is created and nothing renders', async () => {
		const harness = createMigrationHarness();
		await harness.view.onOpen();
		await harness.view.onClose();
		const calls = harness.documents.length;

		const migrated = {
			document: document.implementation.createHTMLDocument('popout'),
		} as unknown as Window;
		await harness.view.handleWindowMigrated(migrated);

		expect(harness.documents).toHaveLength(calls);
		expect(harness.view.contentEl.childElementCount).toBe(0);
	});
});
