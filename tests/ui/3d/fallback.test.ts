/**
 * View robustness contract: WebGL absence, a throwing renderer constructor,
 * context loss, pop-out migration and the text-only label overlay - never a
 * crash - while the dashboard keeps working in the same app.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { App, WorkspaceLeaf } from 'obsidian';
import { describe, expect, it, vi } from 'vitest';
import type { TypedEdge } from '../../../src/model/graph';
import { DashboardStore } from '../../../src/ui/dashboardStore.svelte';
import { DashboardView } from '../../../src/ui/dashboardView';
import { THREE_D_CONSTANTS, type ThreeDConstants } from '../../../src/ui/3d/constants';
import { loadGraphData } from '../../../src/ui/3d/graphData';
import { renderLabels } from '../../../src/ui/3d/labels';
import { View3d } from '../../../src/ui/3d/view3d';
import { openView3d, type View3dDeps } from '../../../src/ui/3d/view3dEntry';
import { probeWebgl } from '../../../src/ui/3d/webglProbe';
import { FakeRendererPort, fakeCanvas } from './fakes';

const MockLeaf = WorkspaceLeaf as unknown as new (app: App) => WorkspaceLeaf;

/** One typed edge with the boring fields defaulted. */
function edge(source: string, target: string): TypedEdge {
	return {
		source,
		target,
		kind: 'explicit',
		confidence: 0.5,
		linktext: target,
		provenance: 'body',
		resolved: true,
	};
}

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

/** Options for the migration harness: a constants override and a graph fixture. */
interface MigrationHarnessOptions {
	constants?: ThreeDConstants;
	files?: string[];
	edges?: Record<string, TypedEdge[]>;
}

/** A mounted view whose canvas factory answers webgl2 first, then context-less. */
function createMigrationHarness(options: MigrationHarnessOptions = {}) {
	const app = App.createConfigured__({ files: {} });
	const leaf = new MockLeaf(app);
	const raf = fakeRaf();
	const documents: Document[] = [];
	const renderers: FakeRendererPort[] = [];
	let canvasCalls = 0;
	const deps = entryDeps({
		loadGraphData: () =>
			loadGraphData({
				files: () => options.files ?? ['a.md'],
				edgesForPath: (path) => ({ ok: true, value: options.edges?.[path] ?? [] }),
				chunk: { now: () => 0, yield: async () => undefined },
			}),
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
		...(options.constants === undefined ? {} : { constants: options.constants }),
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
		// three 0.186 requires WebGL2: a WebGL1-only canvas is unavailable.
		expect(probeWebgl({ getContext: (id) => (id === 'webgl' ? {} : null) })).toBeNull();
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

	it('treats a WebGL1-only canvas as unavailable without trying to build the renderer', async () => {
		const container = createDiv();
		const createRenderer = vi.fn(() => new FakeRendererPort());
		const handle = await openView3d(
			container,
			entryDeps({ createCanvas: () => fakeCanvas('webgl'), createRenderer }),
		);

		expect(createRenderer).not.toHaveBeenCalled();
		expect(container.textContent).toContain('WebGL is unavailable');
		expect(container.textContent).not.toContain('renderer could not be created');
		expect(() => handle.dispose()).not.toThrow();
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

	it('uses the migrated document for the default canvas and its window for frame scheduling', async () => {
		const app = App.createConfigured__({ files: {} });
		const leaf = new MockLeaf(app);
		const renderers: FakeRendererPort[] = [];
		const canvasDocs: Array<Document | null> = [];
		const migratedDoc = document.implementation.createHTMLDocument('popout');
		const rafWindow = {
			requestAnimationFrame: vi.fn(() => 11),
			cancelAnimationFrame: vi.fn(),
			addEventListener: vi.fn(),
			removeEventListener: vi.fn(),
			devicePixelRatio: 1,
		};
		Object.defineProperty(migratedDoc, 'defaultView', {
			configurable: true,
			value: rafWindow,
		});
		const migratedCreate = migratedDoc.createElement.bind(migratedDoc);
		migratedDoc.createElement = ((tag: string, options?: ElementCreationOptions) => {
			const element = migratedCreate(tag, options);
			if (tag === 'canvas') {
				(element as HTMLCanvasElement).getContext = ((kind: string) =>
					kind === 'webgl2' ? {} : null) as HTMLCanvasElement['getContext'];
			}
			return element;
		}) as typeof migratedDoc.createElement;
		const mainCreate = document.createElement.bind(document);
		const mainSpy = vi.spyOn(document, 'createElement').mockImplementation(((
			tag: string,
			options?: ElementCreationOptions,
		) => {
			const element = mainCreate(tag, options);
			if (tag === 'canvas') {
				(element as HTMLCanvasElement).getContext = ((kind: string) =>
					kind === 'webgl2' ? {} : null) as HTMLCanvasElement['getContext'];
			}
			return element;
		}) as typeof document.createElement);

		try {
			const view = new View3d(leaf, {
				loadGraphData: oneNoteLoader(),
				getMetrics: () => null,
				createRenderer: (canvas) => {
					canvasDocs.push(canvas.ownerDocument);
					const renderer = new FakeRendererPort(canvas);
					renderers.push(renderer);
					return renderer;
				},
				chunk: { now: () => 0, yield: async () => undefined },
			});
			await view.onOpen();
			expect(renderers).toHaveLength(1);

			const migrated = { document: migratedDoc } as unknown as Window;
			await view.handleWindowMigrated(migrated);

			expect(canvasDocs).toHaveLength(2);
			expect(canvasDocs[1]).toBe(migratedDoc);
			expect(rafWindow.requestAnimationFrame).toHaveBeenCalledTimes(1);
			expect(renderers[1]!.renders).toHaveLength(1);

			await view.onClose();
			expect(rafWindow.cancelAnimationFrame).toHaveBeenCalledWith(11);
		} finally {
			mainSpy.mockRestore();
		}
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

describe('label overlay', () => {
	it('renders a hostile note name as inert text: textContent round-trips, no img, no payload attribute', () => {
		const container = createDiv();
		const hostile = '<img src=x onerror=alert(1)>';
		renderLabels(container, [{ path: 'evil.md', label: hostile }]);

		const label = container.querySelector('.sgh-3d-label');
		expect(label).not.toBeNull();
		expect(label!.textContent).toBe(hostile);
		expect(container.querySelector('img')).toBeNull();
		expect(label!.querySelector('img')).toBeNull();
		expect(label!.getAttribute('src')).toBeNull();
		expect(label!.getAttribute('onerror')).toBeNull();
		expect(label!.children).toHaveLength(0);
	});

	it('caps to the constants budget and keeps the caller canonical order', () => {
		const entries = Array.from({ length: 5 }, (_, index) => ({
			path: `n${index}.md`,
			label: `n${index}`,
		}));
		const capped = createDiv();
		renderLabels(capped, entries, 3);
		expect(Array.from(capped.querySelectorAll<HTMLElement>('.sgh-3d-label'), (el) => el.textContent)).toEqual([
			'n0',
			'n1',
			'n2',
		]);

		const shipped = createDiv();
		const many = Array.from(
			{ length: THREE_D_CONSTANTS.labels.maxLabels + 10 },
			(_, index) => ({ path: `p${index}`, label: `p${index}` }),
		);
		renderLabels(shipped, many);
		expect(shipped.querySelectorAll('.sgh-3d-label')).toHaveLength(
			THREE_D_CONSTANTS.labels.maxLabels,
		);
	});

	it('removes a label whose node left the visible set and empties on dispose', () => {
		const container = createDiv();
		renderLabels(container, [
			{ path: 'a.md', label: 'a' },
			{ path: 'b.md', label: 'b' },
		]);
		expect(container.querySelectorAll('.sgh-3d-label')).toHaveLength(2);

		const detach = renderLabels(container, [{ path: 'a.md', label: 'a' }]);
		expect(container.querySelectorAll('.sgh-3d-label')).toHaveLength(1);
		expect(container.querySelector('.sgh-3d-label')!.textContent).toBe('a');

		detach();
		expect(container.querySelectorAll('.sgh-3d-label')).toHaveLength(0);
	});

	it('never assigns markup in the label source', () => {
		const source = readFileSync(join(process.cwd(), 'src/ui/3d/labels.ts'), 'utf8');
		// Comments may name the banned APIs; only executable code counts.
		const code = source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '');
		expect(code).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|@html/);
	});
});

describe('3D view stylesheet', () => {
	it('styles the view container, full-size canvas, label overlay and fallback states', () => {
		const css = readFileSync(join(process.cwd(), 'styles.css'), 'utf8');
		for (const selector of [
			'.sgh-3d-view',
			'.sgh-3d-view canvas',
			'.sgh-3d-labels',
			'.sgh-3d-label',
			'.sgh-3d-fallback',
			'.sgh-3d-failure',
			'.sgh-finding-3d',
		]) {
			expect(css).toContain(selector);
		}
	});
});

describe('labels in the mounted view', () => {
	it('renders the visible notes highest-degree first with a code-unit tie-break', async () => {
		const harness = createMigrationHarness({
			files: ['a.md', 'b.md', 'c.md'],
			edges: {
				'a.md': [edge('a.md', 'b.md')],
				'b.md': [edge('b.md', 'c.md'), edge('b.md', 'a.md')],
			},
		});
		await harness.view.onOpen();
		const labels = Array.from(
			harness.view.contentEl.querySelectorAll<HTMLElement>('.sgh-3d-label'),
			(el) => el.textContent,
		);
		// Degrees: b = 3 (in from a, out to c and a), a = 2, c = 1.
		expect(labels).toEqual(['b.md', 'a.md', 'c.md']);
		await harness.view.onClose();
	});

	it('renders zero labels at the reduced tier', async () => {
		const constants: ThreeDConstants = {
			...THREE_D_CONSTANTS,
			lod: {
				...THREE_D_CONSTANTS.lod,
				fullMaxNodes: 1,
				reducedMaxNodes: 100,
				hysteresisRatio: 0,
			},
		};
		const harness = createMigrationHarness({ constants, files: ['a.md', 'b.md', 'c.md'] });
		await harness.view.onOpen();
		const layer = harness.view.contentEl.querySelector('.sgh-3d-labels');
		expect(layer).not.toBeNull();
		expect(layer!.querySelectorAll('.sgh-3d-label')).toHaveLength(0);
		await harness.view.onClose();
	});
});
