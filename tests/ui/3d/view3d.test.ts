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
	type Object3D,
	type PerspectiveCamera,
} from 'three';
import { describe, expect, it, vi } from 'vitest';
import type { TopologicalMetricRecord } from '../../../src/core/detection/types';
import type { Result } from '../../../src/model/errors';
import type { TypedEdge } from '../../../src/model/graph';
import { THREE_D_CONSTANTS, type LodConstants, type ThreeDConstants } from '../../../src/ui/3d/constants';
import { loadGraphData, type LoadedGraph } from '../../../src/ui/3d/graphData';
import { planLod } from '../../../src/ui/3d/lod';
import {
	applyOrbit,
	attachOrbit,
	cameraPosition,
	focusTween,
	type OrbitState,
} from '../../../src/ui/3d/orbitControls';
import { defaultEdgeColor } from '../../../src/ui/3d/palette';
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

/** One metric record with the boring fields defaulted. */
function metric(path: string, community: number | null): TopologicalMetricRecord {
	return { path, inDegree: 0, outDegree: 0, degree: 0, community };
}

/** The shipped constants with one LOD field overridden. */
function withLod(lod: Partial<LodConstants>): ThreeDConstants {
	return { ...THREE_D_CONSTANTS, lod: { ...THREE_D_CONSTANTS.lod, ...lod } };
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

	it('mounts the canvas and label overlay inside the styled view container', async () => {
		const harness = createHarness();
		await harness.view.onOpen();

		const viewport = harness.view.contentEl.querySelector('.sgh-3d-view');
		expect(viewport).not.toBeNull();
		expect(viewport!.querySelector('canvas')).not.toBeNull();
		expect(viewport!.querySelector('.sgh-3d-labels')).not.toBeNull();
	});

	it('uses instance colors without a vertex color attribute on the node material', async () => {
		const harness = createHarness();
		await harness.view.onOpen();

		const scene = harness.renderers[0]!.renders[0]!.scene;
		const nodes = findBySceneName(scene, 'nodes') as InstancedMesh;
		const material = nodes.material as unknown as { vertexColors: boolean };
		// SphereGeometry carries no color attribute: vertexColors would multiply the
		// instance color by the unbound generic color (0,0,0,1), blacking out nodes.
		expect(material.vertexColors).toBe(false);
		expect(nodes.instanceColor).not.toBeNull();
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

	it('renders the typed fallback instead of a scene when the canvas has no WebGL context', async () => {
		// The harness injects `fakeCanvas('webgl2')` for every mount that expects a
		// render; this mount deliberately passes the context-less canvas, so the
		// two outcomes are asserted for opposite inputs and never contradict.
		const harness = createHarness({ overrides: { createCanvas: () => fakeCanvas(null) } });
		await harness.view.onOpen();

		expect(harness.renderers).toHaveLength(0);
		expect(harness.view.contentEl.querySelector('canvas')).toBeNull();
		expect(harness.view.contentEl.textContent).toContain('2D graph dashboard');
		expect(harness.raf.pending()).toBe(0);
	});
});

describe('View3d disposal', () => {
	it('disposes in finally and returns every counter to baseline across two open/close cycles', async () => {
		const geometrySpy = vi.spyOn(BufferGeometry.prototype, 'dispose');
		const materialSpy = vi.spyOn(Material.prototype, 'dispose');
		const instancedSpy = vi.spyOn(InstancedMesh.prototype, 'dispose');
		try {
			const harness = createHarness();

			await harness.view.onOpen();
			const first = harness.renderers[0]!;
			await harness.view.onClose();
			expect(first.disposes).toBe(1);
			expect(first.contextLosses).toBe(1);
			// node sphere, edge segments and focus-highlight segments.
			expect(geometrySpy).toHaveBeenCalledTimes(3);
			expect(materialSpy).toHaveBeenCalledTimes(3);
			expect(instancedSpy).toHaveBeenCalledTimes(1);
			expect(harness.raf.cancelled).toHaveLength(1);
			expect(harness.raf.pending()).toBe(0);
			expect(harness.view.contentEl.childElementCount).toBe(0);

			await harness.view.onOpen();
			await harness.view.onClose();
			expect(harness.renderers).toHaveLength(2);
			expect(harness.renderers[1]!.disposes).toBe(1);
			expect(harness.renderers[1]!.contextLosses).toBe(1);
			expect(geometrySpy).toHaveBeenCalledTimes(6);
			expect(materialSpy).toHaveBeenCalledTimes(6);
			expect(instancedSpy).toHaveBeenCalledTimes(2);
			expect(harness.raf.cancelled).toHaveLength(2);
			expect(harness.raf.pending()).toBe(0);
			expect(harness.view.contentEl.childElementCount).toBe(0);
		} finally {
			geometrySpy.mockRestore();
			materialSpy.mockRestore();
			instancedSpy.mockRestore();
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
		expect(harness.view.contentEl.textContent).not.toContain('could not start');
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
	const cameraPositionOf = (camera: PerspectiveCamera): [number, number, number] => [
		camera.position.x,
		camera.position.y,
		camera.position.z,
	];
	const expectCenteredOnNode = (renderer: FakeRendererPort): [number, number, number] => {
		const render = renderer.renders[renderer.renders.length - 1]!;
		const camera = render.camera as PerspectiveCamera;
		const position = cameraPositionOf(camera);
		const nodes = findBySceneName(render.scene, 'nodes') as InstancedMesh;
		const matrix = nodes.instanceMatrix.array;
		const distance = THREE_D_CONSTANTS.camera.initialDistance;
		const centered = Array.from({ length: nodes.count }, (_, index) => {
			const base = index * 16;
			return [
				Math.abs(matrix[base + 12]! - position[0]) < 1e-3,
				Math.abs(matrix[base + 13]! - position[1]) < 1e-3,
				Math.abs(matrix[base + 14]! + distance - position[2]) < 1e-3,
			].every(Boolean);
		});
		expect(centered).toContain(true);
		return position;
	};

	it('tweens the camera centered on the focused node, highlights its incident edges, and ignores invalid paths', async () => {
		let clock = 0;
		const harness = createHarness({
			focusPath: () => 'b.md',
			overrides: { now: () => clock },
		});
		await harness.view.onOpen();
		const renderer = harness.renderers[0]!;
		const centeredB = expectCenteredOnNode(renderer);
		const highlight = findBySceneName(renderer.renders[0]!.scene, 'highlight') as LineSegments;
		expect(highlight).toBeInstanceOf(LineSegments);

		harness.view.focusNote('a.md');
		const camera = renderer.renders[0]!.camera as PerspectiveCamera;
		expect(cameraPositionOf(camera)).toEqual(centeredB);
		clock += THREE_D_CONSTANTS.camera.focusTweenMs / 2;
		harness.raf.flush();
		const midway = cameraPositionOf(camera);
		expect(midway).not.toEqual(centeredB);
		clock += THREE_D_CONSTANTS.camera.focusTweenMs / 2;
		harness.raf.flush();
		const centeredA = expectCenteredOnNode(renderer);
		expect(centeredA).not.toEqual(centeredB);
		expect(midway[0]).toBeCloseTo((centeredB[0] + centeredA[0]) / 2);
		expect(midway[2]).toBeCloseTo((centeredB[2] + centeredA[2]) / 2);
		// a.md has one incident edge (a.md -> b.md): one highlighted segment.
		expect(highlight.visible).toBe(true);
		expect(highlight.geometry.getAttribute('position').array.length).toBe(6);

		harness.view.focusNote(undefined);
		harness.view.focusNote('unknown.md');
		expect(cameraPositionOf(camera)).toEqual(centeredA);

		harness.view.focusNote('b.md');
		clock += THREE_D_CONSTANTS.camera.focusTweenMs;
		harness.raf.flush();
		const focusedB = cameraPositionOf(camera);
		expect(focusedB[0]).toBeCloseTo(centeredB[0]);
		expect(focusedB[1]).toBeCloseTo(centeredB[1]);
		expect(focusedB[2]).toBeCloseTo(centeredB[2]);
		// b.md has two incident edges: a.md -> b.md and b.md -> c.md.
		expect(highlight.geometry.getAttribute('position').array.length).toBe(12);

		// A focus requested before mount is applied once on mount, to the same target.
		const pending = createHarness();
		pending.view.focusNote('a.md');
		await pending.view.onOpen();
		const pendingPosition = expectCenteredOnNode(pending.renderers[0]!);
		expect(pendingPosition[0]).toBeCloseTo(centeredA[0]);
		expect(pendingPosition[1]).toBeCloseTo(centeredA[1]);
		expect(pendingPosition[2]).toBeCloseTo(centeredA[2]);
	});
});

describe('View3d stale async guard', () => {
	it('never mounts an entry that resolves after close', async () => {
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const openSpy = vi.fn(async () => ({
			focus: vi.fn(),
			dispose: vi.fn(),
			reopen: vi.fn(async () => undefined),
		}));
		const harness = createHarness({
			overrides: {
				loadEntry: async () => {
					await gate;
					return {
						openView3d: openSpy,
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

	it('aborts an in-flight layout and never builds the scene when closed', async () => {
		let releaseYield!: () => void;
		const yieldGate = new Promise<void>((resolve) => {
			releaseYield = resolve;
		});
		let markYieldEntered!: () => void;
		const yielded = new Promise<void>((resolve) => {
			markYieldEntered = resolve;
		});
		let time = 0;
		const harness = createHarness({
			overrides: {
				chunk: {
					now: () => {
						time += 10;
						return time;
					},
					yield: async () => {
						markYieldEntered();
						await yieldGate;
					},
				},
			},
		});

		const opening = harness.view.onOpen();
		await yielded;
		await harness.view.onClose();
		releaseYield();
		await opening;

		expect(harness.renderers[0]!.renders).toHaveLength(0);
		expect(harness.view.contentEl.querySelector('canvas')).toBeNull();
		expect(harness.raf.pending()).toBe(0);
		expect(harness.renderers[0]!.disposes).toBe(1);
	});

	it('disposes a handle that resolves after close', async () => {
		let resolveHandle!: (handle: View3dHandle) => void;
		let mounted!: () => void;
		const mountedOnce = new Promise<void>((resolve) => {
			mounted = resolve;
		});
		const dispose = vi.fn();
		const handle: View3dHandle = {
			focus: vi.fn(),
			dispose,
			reopen: vi.fn(async () => undefined),
		};
		const harness = createHarness({
			overrides: {
				loadEntry: async () => ({
					openView3d: () => {
						mounted();
						return new Promise<View3dHandle>((resolve) => {
							resolveHandle = resolve;
						});
					},
				}),
			},
		});

		const opening = harness.view.onOpen();
		await mountedOnce;
		await harness.view.onClose();
		resolveHandle(handle);
		await opening;

		expect(dispose).toHaveBeenCalledTimes(1);
	});
});

describe('openView3d canvas clamp', () => {
	it('waits for non-zero dimensions and resizes the canvas and camera on window resize', async () => {
		const container = createDiv();
		Object.defineProperty(container, 'clientWidth', { configurable: true, value: 0 });
		Object.defineProperty(container, 'clientHeight', { configurable: true, value: 0 });
		const harness = createHarness();
		const handle = await openView3d(container, harness.deps);
		const renderer = harness.renderers[0]!;

		// A not-yet-laid-out container must not pin the renderer to 0x0.
		expect(renderer.sizes).toHaveLength(0);

		Object.defineProperty(container, 'clientWidth', { configurable: true, value: 800 });
		Object.defineProperty(container, 'clientHeight', { configurable: true, value: 400 });
		window.dispatchEvent(new Event('resize'));
		expect(renderer.sizes[renderer.sizes.length - 1]).toEqual({ width: 800, height: 400 });
		const camera = renderer.renders[0]!.camera as PerspectiveCamera;
		expect(camera.aspect).toBe(2);

		handle.dispose();
	});

	it('clamps container dimensions and devicePixelRatio to the caps', async () => {
		const container = createDiv();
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

describe('LOD consumption', () => {
	it('mounts the aggregated tier when the plan says aggregate', async () => {
		const constants = withLod({
			fullMaxNodes: 2,
			reducedMaxNodes: 3,
			hysteresisRatio: 0,
		});
		const metrics = [
			metric('a.md', 1),
			metric('b.md', 1),
			metric('c.md', 2),
			metric('d.md', 2),
			metric('e.md', null),
		];
		const harness = createHarness({
			constants,
			metrics,
			files: ['a.md', 'b.md', 'c.md', 'd.md', 'e.md'],
			edges: {
				'a.md': [edge('a.md', 'b.md'), edge('a.md', 'c.md')],
				'c.md': [edge('c.md', 'e.md')],
			},
		});

		await harness.view.onOpen();

		const scene = harness.renderers[0]!.renders[0]!.scene;
		const nodes = findBySceneName(scene, 'nodes') as InstancedMesh;
		// Five notes collapse to three community buckets: 1, 2 and the null bucket.
		expect(nodes.count).toBe(3);
		const plan = planLod({ nodeCount: 5, edgeCount: 3 }, null, constants.lod);
		expect(plan.aggregate).toBe(true);
		expect(nodes.count).toBeLessThanOrEqual(plan.nodeLimit);
		const edges = findBySceneName(scene, 'edges') as LineSegments;
		const positions = edges.geometry.getAttribute('position').array;
		const colors = edges.geometry.getAttribute('color').array;
		// Both inter-community edges survive: community:1--community:2 and
		// community:2--unassigned. Each segment has two vertices (six floats).
		expect(positions.length).toBe(12);
		expect(colors.length).toBe(12);
		const neutral = THREE_D_CONSTANTS.palette.neutralTail;
		for (let vertex = 0; vertex < 4; vertex += 1) {
			const base = vertex * 3;
			expect(`${colors[base]!},${colors[base + 1]!},${colors[base + 2]!}`).toBe(
				`${Math.fround(neutral.r)},${Math.fround(neutral.g)},${Math.fround(neutral.b)}`,
			);
		}
		// Every segment endpoint is one of the three rendered aggregate node positions.
		const nodePositions = new Set<string>();
		const matrix = nodes.instanceMatrix.array;
		for (let index = 0; index < nodes.count; index += 1) {
			const base = index * 16;
			nodePositions.add(`${matrix[base + 12]!},${matrix[base + 13]!},${matrix[base + 14]!}`);
		}
		for (let vertex = 0; vertex < 4; vertex += 1) {
			const base = vertex * 3;
			expect(nodePositions.has(`${positions[base]!},${positions[base + 1]!},${positions[base + 2]!}`)).toBe(true);
		}
	});

	it('renders capped ghost nodes and their links in the aggregated tier', async () => {
		const constants = withLod({
			fullMaxNodes: 2,
			reducedMaxNodes: 3,
			hysteresisRatio: 0,
		});
		const metrics = [
			metric('a.md', 1),
			metric('b.md', 1),
			metric('c.md', 2),
			metric('d.md', 2),
		];
		const harness = createHarness({
			constants,
			metrics,
			files: ['a.md', 'b.md', 'c.md', 'd.md'],
			edges: {
				'a.md': [
					edge('a.md', 'c.md'),
					edge('a.md', null, { linktext: 'Missing', resolved: false }),
				],
			},
		});

		await harness.view.onOpen();

		const scene = harness.renderers[0]!.renders[0]!.scene;
		const nodes = findBySceneName(scene, 'nodes') as InstancedMesh;
		// Two community buckets plus the ghost node.
		expect(nodes.count).toBe(3);
		const colors = nodes.instanceColor!.array;
		const ghost = THREE_D_CONSTANTS.palette.ghost;
		expect(`${colors[6]!},${colors[7]!},${colors[8]!}`).toBe(
			`${Math.fround(ghost.r)},${Math.fround(ghost.g)},${Math.fround(ghost.b)}`,
		);
		const edges = findBySceneName(scene, 'edges') as LineSegments;
		// The inter-community edge and the unresolved-link edge both draw.
		expect(edges.geometry.getAttribute('position').array.length).toBe(12);
	});

	it('threads injected palette and edge color constants into the scene buffers', async () => {
		const customPalette = [{ r: 0.123, g: 0.456, b: 0.789 }];
		const constants: ThreeDConstants = {
			...THREE_D_CONSTANTS,
			palette: { ...THREE_D_CONSTANTS.palette, okabeIto: customPalette },
			edgeColor: {
				...THREE_D_CONSTANTS.edgeColor,
				kindBases: {
					...THREE_D_CONSTANTS.edgeColor.kindBases,
					explicit: { r: 1, g: 0, b: 0 },
				},
				minLightness: 0.5,
				maxLightness: 0.5,
			},
		};
		const harness = createHarness({
			constants,
			metrics: [metric('a.md', 5)],
			files: ['a.md', 'b.md'],
			edges: { 'a.md': [edge('a.md', 'b.md')] },
		});

		await harness.view.onOpen();

		const scene = harness.renderers[0]!.renders[0]!.scene;
		const nodes = findBySceneName(scene, 'nodes') as InstancedMesh;
		const nodeColors = nodes.instanceColor!.array;
		expect(`${nodeColors[0]!},${nodeColors[1]!},${nodeColors[2]!}`).toBe(
			`${Math.fround(customPalette[0]!.r)},${Math.fround(customPalette[0]!.g)},${Math.fround(customPalette[0]!.b)}`,
		);
		const edges = findBySceneName(scene, 'edges') as LineSegments;
		const edgeColors = edges.geometry.getAttribute('color').array;
		for (let vertex = 0; vertex < 2; vertex += 1) {
			const base = vertex * 3;
			expect(`${edgeColors[base]!},${edgeColors[base + 1]!},${edgeColors[base + 2]!}`).toBe(
				'1,0,0',
			);
		}
	});

	it('keeps LOD hysteresis per view instance instead of module-global state', async () => {
		const constants = withLod({
			fullMaxNodes: 2,
			reducedMaxNodes: 100,
			hysteresisRatio: 0.5,
		});
		const first = createHarness({ constants, files: ['a.md', 'b.md', 'c.md'] });
		await first.view.onOpen();
		await first.view.onClose();

		const second = createHarness({ constants, files: ['a.md', 'b.md'] });
		await second.view.onOpen();
		expect(second.view.contentEl.querySelectorAll('.sgh-3d-label')).toHaveLength(2);
		await second.view.onClose();
	});

	it('does not commit the LOD tier when the mount fails', async () => {
		const constants = withLod({
			fullMaxNodes: 2,
			reducedMaxNodes: 100,
			hysteresisRatio: 0,
		});
		const lodState: {
			previousTier: null | 'full' | 'reduced' | 'aggregated';
		} = { previousTier: null };
		const harness = createHarness({
			constants,
			files: ['a.md', 'b.md', 'c.md'],
			overrides: {
				lodState,
				createRenderer: (canvas) => {
					const renderer = new FakeRendererPort(canvas);
					renderer.render = () => {
						throw new Error('render boom');
					};
					return renderer;
				},
			},
		});

		await harness.view.onOpen();
		expect(harness.view.contentEl.textContent).toContain('could not start');
		expect(lodState.previousTier).toBeNull();
	});

	it('mounts a hub note with more edge records than a spread call can accept', async () => {
		const hubEdges = Array.from({ length: 130_000 }, (_, index) =>
			edge('hub.md', 'leaf.md', { linktext: `leaf-${index}` }),
		);
		const harness = createHarness({
			files: ['hub.md', 'leaf.md'],
			edges: { 'hub.md': hubEdges },
		});

		await expect(harness.view.onOpen()).resolves.toBeUndefined();
		expect(harness.view.contentEl.querySelector('canvas')).not.toBeNull();
		await harness.view.onClose();
	});

	it('samples edges to the plan limit by priority in the reduced tier', async () => {
		const constants = withLod({
			fullMaxNodes: 4,
			reducedMaxNodes: 100,
			hysteresisRatio: 0,
			maxVisibleEdges: 2,
		});
		const harness = createHarness({
			constants,
			files: ['a.md', 'b.md', 'c.md', 'd.md', 'e.md'],
			edges: {
				'a.md': [
					edge('a.md', 'b.md', { kind: 'semantic', confidence: 0.5 }),
					edge('a.md', 'c.md', { kind: 'explicit', confidence: 0.3 }),
					edge('a.md', 'd.md', { kind: 'ai_generated', confidence: 0.9 }),
					edge('a.md', 'e.md', { kind: 'inferred', confidence: 0.7 }),
					edge('a.md', 'b.md', { kind: 'explicit', confidence: 0.8 }),
				],
			},
		});

		await harness.view.onOpen();

		const scene = harness.renderers[0]!.renders[0]!.scene;
		const edges = findBySceneName(scene, 'edges') as LineSegments;
		const positions = edges.geometry.getAttribute('position').array;
		const colors = edges.geometry.getAttribute('color').array;
		// Exactly two edges (four vertices) survive the cap.
		expect(positions.length).toBe(12);

		// The two highest-priority edges are the explicit ones, confidence first.
		const expected = [defaultEdgeColor('explicit', 0.8), defaultEdgeColor('explicit', 0.3)];
		expected.forEach((rgb, edgeIndex) => {
			for (let vertex = 0; vertex < 2; vertex++) {
				const base = (edgeIndex * 2 + vertex) * 3;
				expect(`${colors[base]!},${colors[base + 1]!},${colors[base + 2]!}`).toBe(
					`${Math.fround(rgb.r)},${Math.fround(rgb.g)},${Math.fround(rgb.b)}`,
				);
			}
		});
	});
});

describe('orbit controls', () => {
	const limits = {
		minDistance: 10,
		maxDistance: 100,
		minPolar: 0.1,
		rotateSpeed: 0.01,
		zoomSpeed: 0.01,
	};
	const base: OrbitState = { azimuth: 0, polar: Math.PI / 2, distance: 50, target: [0, 0, 0] };

	it('rotates on drag with polar clamped and azimuth wrapped to (-PI, PI]', () => {
		const rotated = applyOrbit(base, { type: 'drag', dx: 100, dy: 50 }, limits);
		expect(rotated.azimuth).toBeCloseTo(1);
		expect(rotated.polar).toBeGreaterThan(base.polar);

		const low = applyOrbit({ ...base, polar: 0.11 }, { type: 'drag', dx: 0, dy: -1000 }, limits);
		expect(low.polar).toBe(limits.minPolar);
		const high = applyOrbit(
			{ ...base, polar: Math.PI - 0.11 },
			{ type: 'drag', dx: 0, dy: 1000 },
			limits,
		);
		expect(high.polar).toBeCloseTo(Math.PI - limits.minPolar);

		const wrapped = applyOrbit(
			{ ...base, azimuth: Math.PI - 0.001 },
			{ type: 'drag', dx: 1000, dy: 0 },
			limits,
		);
		expect(wrapped.azimuth).toBeGreaterThan(-Math.PI);
		expect(wrapped.azimuth).toBeLessThanOrEqual(Math.PI);
	});

	it('zooms multiplicatively and stays inside the distance bounds after a hundred wheel events', () => {
		const one = applyOrbit(base, { type: 'wheel', delta: 10 }, limits);
		expect(one.distance).toBeCloseTo(base.distance * Math.exp(10 * limits.zoomSpeed));

		let state = base;
		for (let index = 0; index < 100; index++)
			state = applyOrbit(state, { type: 'wheel', delta: 100 }, limits);
		expect(state.distance).toBe(limits.maxDistance);
		for (let index = 0; index < 100; index++)
			state = applyOrbit(state, { type: 'wheel', delta: -100 }, limits);
		expect(state.distance).toBe(limits.minDistance);
	});

	it('is deterministic and ignores non-finite input', () => {
		const sequence = [
			{ type: 'drag', dx: 2, dy: 3 },
			{ type: 'wheel', delta: 5 },
			{ type: 'pan', dx: 1, dy: -2 },
			{ type: 'drag', dx: 3, dy: 4 },
		] as const;
		const run = () => sequence.reduce((state, input) => applyOrbit(state, input, limits), base);
		expect(run()).toEqual(run());
		expect(applyOrbit(base, { type: 'drag', dx: Number.NaN, dy: 1 }, limits)).toBe(base);
		expect(applyOrbit(base, { type: 'wheel', delta: Number.POSITIVE_INFINITY }, limits)).toBe(
			base,
		);
	});

	it('pans the target in the camera plane without changing distance', () => {
		const panned = applyOrbit(base, { type: 'pan', dx: 10, dy: 5 }, limits);
		expect(panned.distance).toBe(base.distance);
		expect(panned.target).not.toEqual(base.target);

		const camera = cameraPosition(base);
		const forward = [
			camera[0] - base.target[0],
			camera[1] - base.target[1],
			camera[2] - base.target[2],
		];
		const offset = [
			panned.target[0] - base.target[0],
			panned.target[1] - base.target[1],
			panned.target[2] - base.target[2],
		];
		const dot = forward[0]! * offset[0]! + forward[1]! * offset[1]! + forward[2]! * offset[2]!;
		expect(Math.abs(dot)).toBeLessThan(1e-9);
	});

	it('tweens focus monotonically and lands exactly on the target at t = 1', () => {
		const from: [number, number, number] = [0, 0, 0];
		const to: [number, number, number] = [10, -4, 6];
		expect(focusTween(from, to, 0)).toEqual(from);
		const half = focusTween(from, to, 0.5);
		expect(half).toEqual([5, -2, 3]);
		expect(focusTween(from, to, 0.25)[0]).toBeLessThan(half[0]);
		expect(focusTween(from, to, 1)).toEqual(to);
		// Out-of-range t is clamped, never extrapolated.
		expect(focusTween(from, to, 2)).toEqual(to);
	});

	it('attaches listeners and detaches exactly those', () => {
		const element = createDiv();
		const added: string[] = [];
		const removed: string[] = [];
		const add = element.addEventListener.bind(element);
		const remove = element.removeEventListener.bind(element);
		element.addEventListener = ((
			type: string,
			listener: EventListenerOrEventListenerObject,
			options?: boolean | AddEventListenerOptions,
		) => {
			added.push(type);
			add(type, listener, options);
		}) as typeof element.addEventListener;
		element.removeEventListener = ((
			type: string,
			listener: EventListenerOrEventListenerObject,
			options?: boolean | EventListenerOptions,
		) => {
			removed.push(type);
			remove(type, listener, options);
		}) as typeof element.removeEventListener;

		let changes = 0;
		const detach = attachOrbit(
			element,
			base,
			() => {
				changes += 1;
			},
			limits,
		);
		element.dispatchEvent(new WheelEvent('wheel', { deltaY: -50 }));
		expect(changes).toBe(1);

		detach();
		expect(removed).toEqual(added);
		element.dispatchEvent(new WheelEvent('wheel', { deltaY: -50 }));
		expect(changes).toBe(1);
	});
});

describe('label projection', () => {
	it('positions labels in screen space and updates them when the camera moves', async () => {
		const harness = createHarness();
		const container = harness.view.contentEl;
		Object.defineProperty(container, 'clientWidth', { configurable: true, value: 800 });
		Object.defineProperty(container, 'clientHeight', { configurable: true, value: 600 });
		await harness.view.onOpen();

		const label = container.querySelector<HTMLElement>('.sgh-3d-label');
		expect(label).not.toBeNull();
		const before = label!.style.transform;
		expect(before).toContain('translate(');

		const canvas = container.querySelector('canvas')!;
		canvas.dispatchEvent(new WheelEvent('wheel', { deltaY: 100 }));
		harness.raf.flush();
		expect(label!.style.transform).not.toBe(before);
		await harness.view.onClose();
	});
});

describe('orbit wiring', () => {
	it('moves the mounted camera on wheel input and detaches on close', async () => {
		const harness = createHarness();
		await harness.view.onOpen();
		const renderer = harness.renderers[0]!;
		const camera = renderer.renders[0]!.camera as PerspectiveCamera;
		const canvas = harness.view.contentEl.querySelector('canvas')!;
		const beforeZ = camera.position.z;

		canvas.dispatchEvent(new WheelEvent('wheel', { deltaY: 100 }));
		expect(camera.position.z).toBeGreaterThan(beforeZ);

		await harness.view.onClose();
		const afterClose = camera.position.z;
		canvas.dispatchEvent(new WheelEvent('wheel', { deltaY: 100 }));
		expect(camera.position.z).toBe(afterClose);
	});

	it('rotates on drag, pans on shift-drag, and stops on pointerup or pointerleave', async () => {
		const harness = createHarness();
		await harness.view.onOpen();
		const renderer = harness.renderers[0]!;
		const camera = renderer.renders[0]!.camera as PerspectiveCamera;
		const canvas = harness.view.contentEl.querySelector('canvas')!;
		const position = (): number[] => [camera.position.x, camera.position.y, camera.position.z];

		const beforeDrag = position();
		canvas.dispatchEvent(new MouseEvent('pointerdown', { clientX: 100, clientY: 100 }));
		canvas.dispatchEvent(new MouseEvent('pointermove', { clientX: 140, clientY: 120 }));
		expect(position()).not.toEqual(beforeDrag);

		const beforePan = position();
		canvas.dispatchEvent(new MouseEvent('pointermove', { clientX: 160, clientY: 140, shiftKey: true }));
		expect(position()).not.toEqual(beforePan);

		canvas.dispatchEvent(new MouseEvent('pointerup'));
		const afterUp = position();
		canvas.dispatchEvent(new MouseEvent('pointermove', { clientX: 300, clientY: 300 }));
		expect(position()).toEqual(afterUp);

		canvas.dispatchEvent(new MouseEvent('pointerdown', { clientX: 10, clientY: 10 }));
		canvas.dispatchEvent(new MouseEvent('pointerleave'));
		const afterLeave = position();
		canvas.dispatchEvent(new MouseEvent('pointermove', { clientX: 60, clientY: 60 }));
		expect(position()).toEqual(afterLeave);

		await harness.view.onClose();
	});
});

describe('view identity', () => {
	it('names the 3D graph view for the workspace tab', () => {
		const harness = createHarness();
		expect(harness.view.getDisplayText()).toBe('3D graph');
	});
});
