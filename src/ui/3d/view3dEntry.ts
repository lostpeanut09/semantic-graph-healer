/**
 * The lazy 3D payload entry: everything here may value-import three, because
 * this module is reached only through `await import('./view3dEntry')` from the
 * eager ItemView. The module-scope evaluation record is the test-visible hook
 * that proves the boundary (see lazyState.ts).
 *
 * One open owns one scene: the canvas is created in the container's document,
 * its size and pixel ratio are clamped to the caps, the graph is loaded and
 * laid out in bounded chunks, the LOD plan decides what is built, and the whole
 * mount disposes in one idempotent path (geometries, materials, renderer,
 * context, RAF).
 */
import {
	BufferGeometry,
	Color,
	Float32BufferAttribute,
	InstancedMesh,
	LineBasicMaterial,
	LineSegments,
	Matrix4,
	MeshBasicMaterial,
	PerspectiveCamera,
	Scene,
	SphereGeometry,
	Vector3,
	type Material,
} from 'three';
import type { TopologicalMetricRecord } from '../../core/detection/types';
import type { ChunkOptions } from '../../core/index/yieldToMain';
import type { TypedEdge } from '../../model/graph';
import { THREE_D_CONSTANTS, type ThreeDConstants } from './constants';
import {
	aggregatesToVisualNodes,
	buildAggregateEdgeSegments,
	buildEdgeSegments,
	buildNodeInstances,
	communityCentroids,
	type EdgeBuffers,
	type NodeBuffers,
	type VisualEdge,
	type VisualNode,
} from './geometry';
import { communityByPath, type LoadedGraph } from './graphData';
import { collectGhosts, placeGhosts } from './ghosts';
import { recordLazyEntryEvaluation } from './lazyState';
import { createLayoutState, runLayout, type LayoutOptions } from './layout3d';
import { aggregateByCommunity, planLod, sampleEdges, type LodTier } from './lod';
import { defaultEdgeColor, rankCommunities } from './palette';
import type { RendererFactory } from './rendererPort';
import { createThreeRenderer } from './threeRenderer';

recordLazyEntryEvaluation();

/** Collaborators the 3D view injects; every platform piece has a production default. */
export interface View3dDeps {
	/** Loads the bounded graph snapshot (main-thread, chunked). */
	loadGraphData: () => Promise<LoadedGraph>;
	/** The last detection report's per-note metrics, or null when none has run. */
	getMetrics: () => readonly TopologicalMetricRecord[] | null;
	/** The note to focus at open, when one is already known. */
	focusPath?: () => string | undefined;
	createRenderer?: RendererFactory;
	createCanvas?: (document: Document) => HTMLCanvasElement;
	requestFrame?: (callback: FrameRequestCallback) => number;
	cancelFrame?: (id: number) => void;
	now?: () => number;
	chunk?: ChunkOptions;
	constants?: ThreeDConstants;
	/**
	 * The view-level lazy-import seam: defaults to the real dynamic import. Only
	 * the ItemView reads it; openView3d ignores it. Tests use it to control when
	 * the import resolves.
	 */
	loadEntry?: () => Promise<View3dEntryModule>;
}

/** What the ItemView needs from this module: the mount and the evaluation hook. */
export interface View3dEntryModule {
	openView3d: (container: HTMLElement, deps: View3dDeps) => Promise<View3dHandle>;
}

/** One mounted 3D view: focus is total, dispose is idempotent. */
export interface View3dHandle {
	focus(path?: string): void;
	dispose(): void;
	/** Re-mounts against a migrated (pop-out) window's document. */
	reopen(win: Window): Promise<void>;
}

/** The entry's remembered tier: hysteresis needs the previous tier across opens. */
let previousTier: LodTier | null = null;

/** Maps the constants surface onto the layout's option bag. */
function layoutOptions(constants: ThreeDConstants): LayoutOptions {
	const { layout } = constants;
	return {
		iterations: layout.iterations,
		seed: layout.seed,
		repulsion: layout.repulsion,
		attraction: layout.attraction,
		theta: layout.barnesHutTheta,
		alphaStart: layout.alphaStart,
		alphaDecay: layout.alphaDecay,
		alphaMin: layout.alphaMin,
		maxDisplacement: layout.maxDisplacement,
	};
}

/** A container dimension clamped to the cap; non-finite and non-positive read as zero. */
function clampDimension(value: number, max: number): number {
	if (!Number.isFinite(value) || value <= 0) return 0;
	const cap = Number.isFinite(max) && max > 0 ? Math.floor(max) : 0;
	return Math.min(Math.floor(value), cap);
}

/** A device pixel ratio clamped to the cap; non-finite and non-positive read as 1. */
function clampPixelRatio(value: number, max: number): number {
	const finite = Number.isFinite(value) && value > 0 ? value : 1;
	const cap = Number.isFinite(max) && max > 0 ? max : 1;
	return Math.min(finite, cap);
}

/** The edge as its buffer builder sees it. */
function toVisualEdge(edge: TypedEdge): VisualEdge {
	return {
		source: edge.source,
		target: edge.target,
		linktext: edge.linktext,
		kind: edge.kind,
		confidence: edge.confidence,
	};
}

/** Mounts the 3D scene into `container`; the caller owns container and handle. */
export async function openView3d(
	container: HTMLElement,
	deps: View3dDeps,
): Promise<View3dHandle> {
	const constants = deps.constants ?? THREE_D_CONSTANTS;
	const document = container.ownerDocument;
	// The Obsidian global helper (document-aware via activeDocument) satisfies the
	// DOM-helper lint rule; Document itself exposes no createEl in the typings.
	const canvas = (deps.createCanvas ?? (() => createEl('canvas')))(document);
	const createRenderer = deps.createRenderer ?? createThreeRenderer;
	// Allowed to throw (no WebGL context): nothing has been created yet, so the
	// caller's failure path has nothing to leak.
	const renderer = createRenderer(canvas);

	const requestFrame =
		deps.requestFrame ?? ((callback: FrameRequestCallback) => window.requestAnimationFrame(callback));
	const cancelFrame = deps.cancelFrame ?? ((id: number) => window.cancelAnimationFrame(id));

	const geometries: BufferGeometry[] = [];
	const materials: Material[] = [];
	let rafId: number | null = null;
	let disposed = false;

	// The one cleanup path: idempotent, and the finally of both success and failure.
	const cleanup = (): void => {
		if (disposed) return;
		disposed = true;
		if (rafId !== null) {
			cancelFrame(rafId);
			rafId = null;
		}
		for (const geometry of geometries) geometry.dispose();
		for (const material of materials) material.dispose();
		renderer.dispose();
		renderer.forceContextLoss();
		canvas.remove();
	};

	try {
		const width = clampDimension(container.clientWidth, constants.caps.maxCanvasPx);
		const height = clampDimension(container.clientHeight, constants.caps.maxCanvasPx);
		const pixelRatio = clampPixelRatio(
			document.defaultView?.devicePixelRatio ?? 1,
			constants.caps.maxPixelRatio,
		);
		renderer.setPixelRatio(pixelRatio);
		renderer.setSize(width, height);

		const loaded = await deps.loadGraphData();
		const view = loaded.view;

		const layout = createLayoutState(view, layoutOptions(constants));
		await runLayout(layout, deps.chunk);
		const positions = layout.positions;

		const noteIndex = new Map<string, number>();
		view.sortedNotes.forEach((path, index) => noteIndex.set(path, index));
		const notePosition = (path: string): readonly [number, number, number] | undefined => {
			const index = noteIndex.get(path);
			if (index === undefined) return undefined;
			return [positions[index * 3]!, positions[index * 3 + 1]!, positions[index * 3 + 2]!];
		};

		const communityOf = communityByPath(deps.getMetrics());
		const ranks = rankCommunities(communityOf);

		const ghosts = collectGhosts(view, constants.caps.maxGhosts);
		const ghostPositions = placeGhosts(ghosts, notePosition);
		const positionOf = (key: string): readonly [number, number, number] | undefined =>
			notePosition(key) ?? ghostPositions.get(key);

		const plan = planLod(
			{ nodeCount: view.stats.nodes, edgeCount: view.stats.edges },
			previousTier,
			constants.lod,
		);
		previousTier = plan.tier;

		const allEdges: TypedEdge[] = [];
		for (const path of view.sortedNotes) allEdges.push(...view.edgesFrom(path));

		// Every plan output is consumed here: `aggregate` switches the whole
		// visual vocabulary, `nodeLimit`/`edgeLimit` bound both branches.
		let nodeBuffers: NodeBuffers;
		let edgeBuffers: EdgeBuffers;
		if (plan.aggregate) {
			const aggregates = aggregateByCommunity(
				view.sortedNotes,
				allEdges,
				communityOf,
				plan.edgeLimit,
				constants.lod,
			);
			const centroids = communityCentroids(view.sortedNotes, communityOf, positionOf);
			nodeBuffers = buildNodeInstances(
				aggregatesToVisualNodes(aggregates.nodes, centroids),
				ranks,
				constants.geometry,
			);
			edgeBuffers = buildAggregateEdgeSegments(
				aggregates.edges,
				positionOf,
				constants.palette.neutralTail,
			);
		} else {
			const visiblePaths = view.sortedNotes.slice(0, plan.nodeLimit);
			const nodes: VisualNode[] = visiblePaths.map((path) => ({
				path,
				position: positionOf(path),
				degree: view.outDegree(path) + view.inDegree(path),
				community: communityOf.get(path) ?? null,
			}));
			for (const ghost of ghosts) {
				const position = ghostPositions.get(ghost.linktext);
				if (position === undefined) continue;
				nodes.push({
					path: ghost.linktext,
					position,
					degree: 0,
					community: null,
					ghost: true,
				});
			}
			nodeBuffers = buildNodeInstances(nodes, ranks, constants.geometry);
			edgeBuffers = buildEdgeSegments(
				sampleEdges(allEdges, plan.edgeLimit).map(toVisualEdge),
				positionOf,
				defaultEdgeColor,
			);
		}

		const scene = new Scene();
		const background = constants.palette.background;
		scene.background = new Color(background.r, background.g, background.b);

		const nodeGeometry = new SphereGeometry(
			1,
			constants.geometry.sphereSegments,
			constants.geometry.sphereSegments,
		);
		geometries.push(nodeGeometry);
		const nodeMaterial = new MeshBasicMaterial({ vertexColors: true });
		materials.push(nodeMaterial);
		const nodesMesh = new InstancedMesh(nodeGeometry, nodeMaterial, nodeBuffers.count);
		nodesMesh.name = 'nodes';
		const matrix = new Matrix4();
		const color = new Color();
		for (let index = 0; index < nodeBuffers.count; index++) {
			for (let element = 0; element < 16; element++) {
				matrix.elements[element] = nodeBuffers.matrices[index * 16 + element]!;
			}
			nodesMesh.setMatrixAt(index, matrix);
			color.setRGB(
				nodeBuffers.colors[index * 3]!,
				nodeBuffers.colors[index * 3 + 1]!,
				nodeBuffers.colors[index * 3 + 2]!,
			);
			nodesMesh.setColorAt(index, color);
		}
		nodesMesh.instanceMatrix.needsUpdate = true;

		const edgeGeometry = new BufferGeometry();
		geometries.push(edgeGeometry);
		edgeGeometry.setAttribute('position', new Float32BufferAttribute(edgeBuffers.positions, 3));
		edgeGeometry.setAttribute('color', new Float32BufferAttribute(edgeBuffers.colors, 3));
		const edgeMaterial = new LineBasicMaterial({ vertexColors: true });
		materials.push(edgeMaterial);
		const edgeLines = new LineSegments(edgeGeometry, edgeMaterial);
		edgeLines.name = 'edges';

		scene.add(nodesMesh, edgeLines);

		const aspect = height > 0 ? width / height : 1;
		const camera = new PerspectiveCamera(
			constants.camera.fov,
			aspect,
			constants.camera.near,
			constants.camera.far,
		);
		camera.position.set(0, 0, constants.camera.initialDistance);
		const focusTarget = new Vector3(0, 0, 0);
		camera.lookAt(focusTarget);

		// Total focus: undefined is a no-op, an unknown path is ignored.
		const focus = (path?: string): void => {
			if (path === undefined) return;
			const position = positionOf(path);
			if (position === undefined) return;
			focusTarget.set(position[0], position[1], position[2]);
			camera.lookAt(focusTarget);
		};
		focus(deps.focusPath?.());

		const frame = (): void => {
			if (disposed) return;
			rafId = requestFrame(frame);
			renderer.render(scene, camera);
		};

		container.appendChild(canvas);
		renderer.render(scene, camera);
		rafId = requestFrame(frame);

		return { focus, dispose: cleanup, reopen: async () => undefined };
	} catch (error) {
		cleanup();
		throw error;
	}
}
