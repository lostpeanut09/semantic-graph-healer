/**
 * The 3D view's end-to-end contract: one lazy entry, one mounted scene, full
 * disposal in finally, epoch-guarded async, clamped canvas sizing and focus
 * handoff - all against a recording RendererPort, never a GPU.
 */
import { App, WorkspaceLeaf } from 'obsidian';
import {
	BufferGeometry,
	InstancedMesh,
	LineSegments,
	Material,
	Vector3,
	type Object3D,
	type PerspectiveCamera,
} from 'three';
import { describe, expect, it, vi } from 'vitest';
import type { TopologicalMetricRecord } from '../../../src/core/detection/types';
import type { Result } from '../../../src/model/errors';
import type { TypedEdge } from '../../../src/model/graph';
import { THREE_D_CONSTANTS, type ThreeDConstants } from '../../../src/ui/3d/constants';
import { loadGraphData, type LoadedGraph } from '../../../src/ui/3d/graphData';
import { View3d } from '../../../src/ui/3d/view3d';
import {
	openView3d,
	type View3dDeps,
	type View3dEntryModule,
	type View3dHandle,
} from '../../../src/ui/3d/view3dEntry';
import { FakeRendererPort, fakeCanvas } from './fakes';

/** The mock leaf is constructed with its app (Obsidian normally creates leaves itself). */
const MockLeaf = WorkspaceLeaf as unknown as new (app: App) => WorkspaceLeaf;

/** One typed edge with the boring fields defaulted. */
function edge(source: string, target: string | null, overrides: Partial<TypedEdge> = {}): TypedEdge {
	return {
		source,
		target,
		kind: 'explicit',
		confidence: 0.5,
		linktext: target ?? 'unresolved',
		provenance: 'body',
		resolved: target !== null,
		...overrides,
	};
}

/** A metadata port over a fixed edge map. */
function metadataSource(edgesByPath: Record<string, TypedEdge[]>) {
	return (path: string): Result<TypedEdge[]> => ({ ok: true, value: edgesByPath[path] ?? [] });
}

/** A real chunked loader over a fixed note/edge fixture. */
function graphLoader(
	files: readonly string[],
	edgesByPath: Record<string, TypedEdge[]>,
): () => Promise<LoadedGraph> {
	return () =>
		loadGraphData({
			files: () => files,
			edgesForPath: metadataSource(edgesByPath),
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

interface HarnessOptions {
	constants?: ThreeDConstants;
	metrics?: readonly TopologicalMetricRecord[] | null;
	focusPath?: () => string | undefined;
	files?: string[];
	edges?: Record<string, TypedEdge[]>;
	overrides?: Partial<View3dDeps>;
}

/** One eager view over a mock leaf, a recording renderer factory and a fake clock. */
function createHarness(options: HarnessOptions = {}) {
	const app = App.createConfigured__({ files: {} });
	const leaf = new MockLeaf(app);
	const raf = fakeRaf();
	const renderers: FakeRendererPort[] = [];
	const files = options.files ?? ['a.md', 'b.md', 'c.md'];
	const edges = options.edges ?? {
		'a.md': [edge('a.md', 'b.md')],
		'b.md': [edge('b.md', 'c.md')],
	};
	const deps: View3dDeps = {
		loadGraphData: graphLoader(files, edges),
		getMetrics: () => options.metrics ?? null,
		createCanvas: () => fakeCanvas('webgl2'),
		createRenderer: (canvas) => {
			const renderer = new FakeRendererPort(canvas);
			renderers.push(renderer);
			return renderer;
		},
		requestFrame: raf.request,
		cancelFrame: raf.cancel,
		chunk: { now: () => 0, yield: async () => undefined },
		...(options.constants === undefined ? {} : { constants: options.constants }),
		...(options.focusPath === undefined ? {} : { focusPath: options.focusPath }),
		...options.overrides,
	};
	const view = new View3d(leaf, deps);
	return { app, leaf, view, deps, renderers, raf };
}

/** Depth-first search for a named object in a scene graph. */
function findBySceneName(root: Object3D, name: string): Object3D | undefined {
	if (root.name === name) return root;
	for (const child of root.children) {
		const found = findBySceneName(child, name);
		if (found !== undefined) return found;
	}
	return undefined;
}

/** The last render's camera direction (what the camera looks at). */
function cameraDirection(renderer: FakeRendererPort): Vector3 {
	const render = renderer.renders[renderer.renders.length - 1]!;
	const camera = render.camera as PerspectiveCamera;
	return camera.getWorldDirection(new Vector3());
}

describe('View3d mount', () => {
	it('mounts one scene on open: one render, an InstancedMesh of nodes and one LineSegments of edges', async () => {
		const harness = createHarness();
		await harness.view.onOpen();

		expect(harness.renderers).toHaveLength(1);
		const renderer = harness.renderers[0]!;
		expect(renderer.renders).toHaveLength(1);
		const scene = renderer.renders[0]!.scene;
		const nodes = findBySceneName(scene, 'nodes');
		expect(nodes).toBeInstanceOf(InstancedMesh);
		expect((nodes as InstancedMesh).count).toBe(3);
		const edges = findBySceneName(scene, 'edges');
		expect(edges).toBeInstanceOf(LineSegments);
		expect(harness.view.contentEl.querySelector('canvas')).not.toBeNull();
	});

	it('renders once per RAF tick', async () => {
		const harness = createHarness();
		await harness.view.onOpen();
		const renderer = harness.renderers[0]!;
		expect(renderer.renders).toHaveLength(1);
		harness.raf.flush();
		expect(renderer.renders).toHaveLength(2);
		harness.raf.flush();
		expect(renderer.renders).toHaveLength(3);
	});

	it('treats a second onOpen as a no-op: one render, one canvas, one handle', async () => {
		const harness = createHarness();
		await harness.view.onOpen();
		await harness.view.onOpen();

		expect(harness.renderers).toHaveLength(1);
		expect(harness.renderers[0]!.renders).toHaveLength(1);
		expect(harness.view.contentEl.querySelectorAll('canvas')).toHaveLength(1);
	});
});

describe('View3d disposal', () => {
	it('disposes in finally and returns every counter to baseline across two open/close cycles', async () => {
		const geometrySpy = vi.spyOn(BufferGeometry.prototype, 'dispose');
		const materialSpy = vi.spyOn(Material.prototype, 'dispose');
		try {
			const harness = createHarness();

			await harness.view.onOpen();
			const first = harness.renderers[0]!;
			await harness.view.onClose();
			expect(first.disposes).toBe(1);
			expect(first.contextLosses).toBe(1);
			expect(geometrySpy).toHaveBeenCalledTimes(2);
			expect(materialSpy).toHaveBeenCalledTimes(2);
			expect(harness.raf.cancelled).toHaveLength(1);
			expect(harness.raf.pending()).toBe(0);
			expect(harness.view.contentEl.childElementCount).toBe(0);

			await harness.view.onOpen();
			await harness.view.onClose();
			expect(harness.renderers).toHaveLength(2);
			expect(harness.renderers[1]!.disposes).toBe(1);
			expect(harness.renderers[1]!.contextLosses).toBe(1);
			expect(geometrySpy).toHaveBeenCalledTimes(4);
			expect(materialSpy).toHaveBeenCalledTimes(4);
			expect(harness.raf.cancelled).toHaveLength(2);
			expect(harness.raf.pending()).toBe(0);
			expect(harness.view.contentEl.childElementCount).toBe(0);
		} finally {
			geometrySpy.mockRestore();
			materialSpy.mockRestore();
		}
	});
});

describe('View3d failure handling', () => {
	it('renders a plain-text message on a rejected loader, leaks nothing, and retries on the next open', async () => {
		let attempts = 0;
		const loader = graphLoader(['a.md'], { 'a.md': [] });
		const harness = createHarness({
			overrides: {
				loadGraphData: async () => {
					attempts += 1;
					if (attempts === 1) throw new Error('vault unavailable');
					return loader();
				},
			},
		});

		await harness.view.onOpen();
		expect(harness.view.contentEl.textContent).toContain('could not start');
		expect(harness.view.contentEl.querySelector('canvas')).toBeNull();
		expect(harness.raf.pending()).toBe(0);
		expect(harness.renderers[0]!.renders).toHaveLength(0);
		expect(harness.renderers[0]!.disposes).toBe(1);

		await harness.view.onOpen();
		expect(attempts).toBe(2);
		expect(harness.renderers).toHaveLength(2);
		expect(harness.renderers[1]!.renders).toHaveLength(1);
		expect(harness.view.contentEl.querySelector('canvas')).not.toBeNull();
	});

	it('handles a throwing renderer factory the same way: typed message, no leak', async () => {
		const harness = createHarness({
			overrides: {
				createRenderer: () => {
					throw new Error('no webgl context');
				},
			},
		});

		await harness.view.onOpen();
		expect(harness.view.contentEl.textContent).toContain('could not start');
		expect(harness.view.contentEl.querySelector('canvas')).toBeNull();
		expect(harness.raf.pending()).toBe(0);
	});
});

describe('View3d focus handoff', () => {
	it('applies focusPath at open, moves on focus, ignores undefined and unknown, and applies a pre-mount focus once', async () => {
		const harness = createHarness({ focusPath: () => 'b.md' });
		await harness.view.onOpen();
		const renderer = harness.renderers[0]!;
		const focusedB = cameraDirection(renderer);

		harness.view.focusNote('a.md');
		const focusedA = cameraDirection(renderer);
		expect(focusedA).not.toEqual(focusedB);

		harness.view.focusNote(undefined);
		expect(cameraDirection(renderer)).toEqual(focusedA);

		harness.view.focusNote('unknown.md');
		expect(cameraDirection(renderer)).toEqual(focusedA);

		harness.view.focusNote('b.md');
		expect(cameraDirection(renderer)).toEqual(focusedB);

		// A focus requested before mount is applied once on mount, to the same target.
		const pending = createHarness();
		pending.view.focusNote('a.md');
		await pending.view.onOpen();
		expect(cameraDirection(pending.renderers[0]!)).toEqual(focusedA);
	});
});

describe('View3d stale async guard', () => {
	it('never mounts an entry that resolves after close', async () => {
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const openSpy = vi.fn(async () => ({ focus: vi.fn(), dispose: vi.fn() }));
		const harness = createHarness({
			overrides: {
				loadEntry: async () => {
					await gate;
					return {
						openView3d: openSpy,
						recordLazyEntryEvaluation: () => undefined,
					} satisfies View3dEntryModule;
				},
			},
		});

		const opening = harness.view.onOpen();
		await harness.view.onClose();
		release();
		await opening;

		expect(openSpy).not.toHaveBeenCalled();
		expect(harness.renderers).toHaveLength(0);
		expect(harness.raf.pending()).toBe(0);
	});

	it('disposes a handle that resolves after close', async () => {
		let resolveHandle!: (handle: View3dHandle) => void;
		let mounted!: () => void;
		const mountedOnce = new Promise<void>((resolve) => {
			mounted = resolve;
		});
		const handle: View3dHandle = { focus: vi.fn(), dispose: vi.fn() };
		const harness = createHarness({
			overrides: {
				loadEntry: async () => ({
					openView3d: () => {
						mounted();
						return new Promise<View3dHandle>((resolve) => {
							resolveHandle = resolve;
						});
					},
					recordLazyEntryEvaluation: () => undefined,
				}),
			},
		});

		const opening = harness.view.onOpen();
		await mountedOnce;
		await harness.view.onClose();
		resolveHandle(handle);
		await opening;

		expect(handle.dispose).toHaveBeenCalledTimes(1);
	});
});

describe('openView3d canvas clamp', () => {
	it('clamps container dimensions and devicePixelRatio to the caps', async () => {
		const container = document.createElement('div');
		Object.defineProperty(container, 'clientWidth', { value: 100_000 });
		Object.defineProperty(container, 'clientHeight', { value: 100_000 });
		const originalRatio = window.devicePixelRatio;
		Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: 8 });
		try {
			const harness = createHarness();
			const handle = await openView3d(container, harness.deps);
			const renderer = harness.renderers[0]!;
			const size = renderer.sizes[0]!;
			expect(size.width).toBeLessThanOrEqual(THREE_D_CONSTANTS.caps.maxCanvasPx);
			expect(size.height).toBeLessThanOrEqual(THREE_D_CONSTANTS.caps.maxCanvasPx);
			expect(renderer.pixelRatios[0]!).toBeLessThanOrEqual(
				THREE_D_CONSTANTS.caps.maxPixelRatio,
			);
			handle.dispose();
		} finally {
			Object.defineProperty(window, 'devicePixelRatio', {
				configurable: true,
				value: originalRatio,
			});
		}
	});
});
