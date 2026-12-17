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
import { compareCodeUnits } from '../../core/detection/id';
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
import { renderLabels, type LabelEntry } from './labels';
import {
	aggregateBucketKey,
	aggregateByCommunity,
	planLod,
	sampleEdges,
	type AggregateEdge,
	type LodTier,
} from './lod';
import {
	attachOrbit,
	cameraPosition,
	focusTween,
	type OrbitState,
} from './orbitControls';
import { defaultEdgeColor, rankCommunities } from './palette';
import type { RendererFactory, RendererPort } from './rendererPort';
import { createThreeRenderer } from './threeRenderer';
import { probeWebgl } from './webglProbe';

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
	/** Aborted by the view when it closes: stops the layout between slices. */
	signal?: AbortSignal;
	/** Per-view LOD hysteresis state; shared across remounts of the same handle. */
	lodState?: { previousTier: LodTier | null };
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
	focus(path?: string, immediate?: boolean): void;
	dispose(): void;
	/** Re-mounts against a migrated (pop-out) window's document. */
	reopen(win: Window): Promise<void>;
}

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

/** One mounted scene inside the stable public handle. */
interface MountedView {
	focus(path?: string, immediate?: boolean): void;
	dispose(): void;
}

/** An in-flight focus-note camera tween between the last and next orbit state. */
interface FocusAnimation {
	readonly fromPosition: readonly [number, number, number];
	readonly toPosition: readonly [number, number, number];
	readonly fromTarget: readonly [number, number, number];
	readonly toTarget: readonly [number, number, number];
	readonly start: number;
	readonly duration: number;
}

/** The typed fallback state: the two ways the 3D mount can decline to render. */
export type View3dFallbackState = { kind: 'webgl-unavailable' } | { kind: 'mount-failed' };

/** The locked fallback sentences: plain text, the 2D dashboard named as the remaining path. */
const FALLBACK_MESSAGES: Readonly<Record<View3dFallbackState['kind'], string>> = Object.freeze({
	'webgl-unavailable':
		'The 3D view could not start: WebGL is unavailable in this window. The 2D graph dashboard remains fully usable.',
	'mount-failed':
		'The 3D view could not start: the renderer could not be created. The 2D graph dashboard remains fully usable.',
});

/** Renders the typed fallback as one plain-text paragraph (never markup). */
function renderFallback(container: HTMLElement, state: View3dFallbackState): void {
	container.createEl('p', { cls: 'sgh-3d-fallback', text: FALLBACK_MESSAGES[state.kind] });
}

/** A mount that renders nothing: the fallback already owns the container. */
function declinedMount(): MountedView {
	return { focus: () => undefined, dispose: () => undefined };
}

/** Mounts the 3D scene into `container`; the caller owns container and handle. */
export async function openView3d(
	container: HTMLElement,
	deps: View3dDeps,
): Promise<View3dHandle> {
	let current: MountedView | null = null;
	const disposeCurrent = (): void => {
		current?.dispose();
		current = null;
	};
	const mountDeps: View3dDeps =
		deps.lodState === undefined ? { ...deps, lodState: { previousTier: null } } : deps;
	current = await mountView3d(container, container.ownerDocument, mountDeps);
	return {
		focus: (path?: string, immediate?: boolean): void => current?.focus(path, immediate),
		dispose: disposeCurrent,
		// Pop-out migration: the old-document mount is disposed, then the same
		// container is re-opened against the new window's document.
		reopen: async (win: Window): Promise<void> => {
			disposeCurrent();
			container.textContent = '';
			current = await mountView3d(container, win.document, mountDeps);
		},
	};
}

/** One scene mount against a given document; the reopen path reuses it. */
async function mountView3d(
	container: HTMLElement,
	document: Document,
	deps: View3dDeps,
): Promise<MountedView> {
	const constants = deps.constants ?? THREE_D_CONSTANTS;
	const lodState = deps.lodState ?? { previousTier: null };
	const now = deps.now ?? (() => Date.now());
	const signal = deps.signal;
	const isAborted = (): boolean => signal?.aborted === true;
	const canvas = (deps.createCanvas ?? ((doc: Document) => doc.createElement('canvas')))(document);

	// Probe before creation: three's constructor throws with no context, and a
	// probe that never throws is the only way to decide without a try/catch.
	const mode = probeWebgl(canvas);
	if (mode === null) {
		renderFallback(container, { kind: 'webgl-unavailable' });
		return declinedMount();
	}

	const createRenderer = deps.createRenderer ?? createThreeRenderer;
	let renderer: RendererPort;
	try {
		renderer = createRenderer(canvas);
	} catch {
		// The probe passed but the constructor still threw (context races, GPU
		// resets): the same typed fallback, and nothing was created to leak.
		renderFallback(container, { kind: 'mount-failed' });
		return declinedMount();
	}

	const frameWindow = document.defaultView ?? window;
	const requestFrame =
		deps.requestFrame ??
		((callback: FrameRequestCallback) => frameWindow.requestAnimationFrame(callback));
	const cancelFrame =
		deps.cancelFrame ?? ((id: number) => frameWindow.cancelAnimationFrame(id));

	const geometries: BufferGeometry[] = [];
	const materials: Material[] = [];
	let rafId: number | null = null;
	let disposed = false;
	/** Removes the orbit listeners; null until the camera exists. */
	let detachOrbit: (() => void) | null = null;
	/** Removes the label spans and the layer; null until the overlay exists. */
	let detachLabels: (() => void) | null = null;
	let labelLayer: HTMLElement | null = null;
	let viewport: HTMLElement | null = null;
	let instancedNodes: InstancedMesh | null = null;
	let width = 0;
	let height = 0;
	let sized = false;
	let lastPixelRatio = -1;
	let resizeObserver: ResizeObserver | null = null;
	let removeWindowResize: (() => void) | null = null;

	// Context loss after a successful mount: tear everything down through the
	// same idempotent path, then leave the typed fallback in the container.
	function onContextLost(): void {
		cleanup();
		renderFallback(container, { kind: 'webgl-unavailable' });
	}

	// The one cleanup path: idempotent, and the finally of both success and failure.
	function cleanup(): void {
		if (disposed) return;
		disposed = true;
		// The listener goes first: forceContextLoss below can re-dispatch the event.
		canvas.removeEventListener('webglcontextlost', onContextLost);
		detachOrbit?.();
		detachOrbit = null;
		detachLabels?.();
		detachLabels = null;
		labelLayer?.remove();
		labelLayer = null;
		viewport?.remove();
		viewport = null;
		resizeObserver?.disconnect();
		resizeObserver = null;
		removeWindowResize?.();
		removeWindowResize = null;
		if (rafId !== null) {
			cancelFrame(rafId);
			rafId = null;
		}
		instancedNodes?.dispose();
		instancedNodes = null;
		for (const geometry of geometries) geometry.dispose();
		for (const material of materials) material.dispose();
		renderer.dispose();
		renderer.forceContextLoss();
		canvas.remove();
	}

	canvas.addEventListener('webglcontextlost', onContextLost);

	try {
		if (isAborted()) {
			cleanup();
			return declinedMount();
		}
		const loaded = await deps.loadGraphData();
		if (isAborted()) {
			cleanup();
			return declinedMount();
		}
		const view = loaded.view;

		const layout = createLayoutState(view, layoutOptions(constants));
		await runLayout(layout, { ...deps.chunk, shouldStop: isAborted });
		if (isAborted()) {
			cleanup();
			return declinedMount();
		}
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
			lodState.previousTier,
			constants.lod,
		);

		const allEdges: TypedEdge[] = [];
		for (const path of view.sortedNotes) {
			for (const edge of view.edgesFrom(path)) allEdges.push(edge);
		}

		// Every plan output is consumed here: `aggregate` switches the whole
		// visual vocabulary, `nodeLimit`/`edgeLimit` bound both branches.
		let nodeBuffers: NodeBuffers;
		let edgeBuffers: EdgeBuffers;
		// The label layer's entries in canonical order: highest degree first,
		// code units on a tie. The aggregate tier has no per-note labels.
		let labelEntries: readonly LabelEntry[] = [];
		if (plan.aggregate) {
			const aggregates = aggregateByCommunity(
				view.sortedNotes,
				allEdges,
				communityOf,
				plan.edgeLimit,
				constants.lod,
			);
			const centroids = communityCentroids(view.sortedNotes, communityOf, positionOf);
			const aggregateNodes = aggregatesToVisualNodes(aggregates.nodes, centroids);
			const aggregatePositions = new Map<string, readonly [number, number, number]>();
			for (const node of aggregateNodes) {
				if (node.position !== undefined) aggregatePositions.set(node.path, node.position);
			}
			// Ghosts survive the aggregated tier as their own capped nodes; their
			// unresolved links start at the source community's centroid.
			const ghostNodes: VisualNode[] = [];
			for (const ghost of ghosts) {
				const position = ghostPositions.get(ghost.linktext);
				if (position === undefined) continue;
				ghostNodes.push({
					path: ghost.linktext,
					position,
					degree: 0,
					community: null,
					ghost: true,
				});
			}
			const aggregateEdgeMap = new Map<string, AggregateEdge>();
			for (const edge of aggregates.edges) {
				aggregateEdgeMap.set(`${edge.source}\u0000${edge.target}`, edge);
			}
			for (const edge of allEdges) {
				if (edge.target !== null || !ghostPositions.has(edge.linktext)) continue;
				const source = aggregateBucketKey(communityOf.get(edge.source) ?? null);
				if (!aggregatePositions.has(source)) continue;
				const key = `${source}\u0000${edge.linktext}`;
				const existing = aggregateEdgeMap.get(key);
				aggregateEdgeMap.set(
					key,
					existing
						? { source, target: edge.linktext, weight: existing.weight + 1 }
						: { source, target: edge.linktext, weight: 1 },
				);
			}
			const aggregateEdgePositionOf = (
				key: string,
			): readonly [number, number, number] | undefined =>
				aggregatePositions.get(key) ?? ghostPositions.get(key);
			nodeBuffers = buildNodeInstances(
				[...aggregateNodes, ...ghostNodes],
				ranks,
				constants.geometry,
				constants.palette,
			);
			edgeBuffers = buildAggregateEdgeSegments(
				[...aggregateEdgeMap.values()].slice(0, plan.edgeLimit),
				aggregateEdgePositionOf,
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
			nodeBuffers = buildNodeInstances(
				nodes,
				ranks,
				constants.geometry,
				constants.palette,
			);
			edgeBuffers = buildEdgeSegments(
				sampleEdges(allEdges, plan.edgeLimit).map(toVisualEdge),
				positionOf,
				(kind, confidence) => defaultEdgeColor(kind, confidence, constants.edgeColor),
			);
			labelEntries = nodes
				.filter((node) => node.position !== undefined)
				.map((node) => ({ path: node.path, label: node.path, degree: node.degree }))
				.sort((a, b) => b.degree - a.degree || compareCodeUnits(a.path, b.path))
				.map(({ path, label }) => ({ path, label }));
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
		// Instance colors ride InstancedMesh.instanceColor; vertexColors would
		// require a geometry color attribute that SphereGeometry does not carry.
		const nodeMaterial = new MeshBasicMaterial({ vertexColors: false });
		materials.push(nodeMaterial);
		const nodesMesh = new InstancedMesh(nodeGeometry, nodeMaterial, nodeBuffers.count);
		instancedNodes = nodesMesh;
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
		if (nodesMesh.instanceColor !== null) nodesMesh.instanceColor.needsUpdate = true;

		const edgeGeometry = new BufferGeometry();
		geometries.push(edgeGeometry);
		edgeGeometry.setAttribute('position', new Float32BufferAttribute(edgeBuffers.positions, 3));
		edgeGeometry.setAttribute('color', new Float32BufferAttribute(edgeBuffers.colors, 3));
		const edgeMaterial = new LineBasicMaterial({ vertexColors: true });
		materials.push(edgeMaterial);
		const edgeLines = new LineSegments(edgeGeometry, edgeMaterial);
		edgeLines.name = 'edges';

		const highlightGeometry = new BufferGeometry();
		geometries.push(highlightGeometry);
		highlightGeometry.setAttribute(
			'position',
			new Float32BufferAttribute(new Float32Array(0), 3),
		);
		highlightGeometry.setAttribute('color', new Float32BufferAttribute(new Float32Array(0), 3));
		const highlightMaterial = new LineBasicMaterial({ vertexColors: true });
		materials.push(highlightMaterial);
		const highlightLines = new LineSegments(highlightGeometry, highlightMaterial);
		highlightLines.name = 'highlight';
		highlightLines.visible = false;

		scene.add(nodesMesh, edgeLines, highlightLines);

		const camera = new PerspectiveCamera(
			constants.camera.fov,
			1,
			constants.camera.near,
			constants.camera.far,
		);
		camera.position.set(0, 0, constants.camera.initialDistance);
		const focusTarget = new Vector3(0, 0, 0);
		camera.lookAt(focusTarget);

		// The orbit state starts exactly at the camera's initial position
		// (azimuth 0, polar PI/2, the configured distance) and is the single
		// source the camera position is recomputed from after any interaction.
		let orbit: OrbitState = {
			azimuth: 0,
			polar: Math.PI / 2,
			distance: constants.camera.initialDistance,
			target: [0, 0, 0],
		};
		let focusAnimation: FocusAnimation | null = null;
		const applyOrbitState = (next: OrbitState): void => {
			focusAnimation = null;
			orbit = next;
			const position = cameraPosition(next);
			camera.position.set(position[0], position[1], position[2]);
			focusTarget.set(next.target[0], next.target[1], next.target[2]);
			camera.lookAt(focusTarget);
		};
		// attachOrbit holds its own copy of the state, so focus re-attaches with
		// the new target instead of letting the next event rotate the old one.
		detachOrbit = attachOrbit(canvas, orbit, applyOrbitState, constants.camera);

		// Size is applied only once the canvas is attached and the container has
		// non-zero dimensions; resize/DPR changes re-apply it and fix the aspect.
		const applySize = (): void => {
			if (disposed) return;
			const nextWidth = clampDimension(container.clientWidth, constants.caps.maxCanvasPx);
			const nextHeight = clampDimension(container.clientHeight, constants.caps.maxCanvasPx);
			if (nextWidth <= 0 || nextHeight <= 0) return;
			const nextRatio = clampPixelRatio(
				document.defaultView?.devicePixelRatio ?? 1,
				constants.caps.maxPixelRatio,
			);
			if (sized && nextWidth === width && nextHeight === height && nextRatio === lastPixelRatio) {
				return;
			}
			width = nextWidth;
			height = nextHeight;
			lastPixelRatio = nextRatio;
			sized = true;
			renderer.setPixelRatio(nextRatio);
			renderer.setSize(width, height);
			camera.aspect = width / height;
			camera.updateProjectionMatrix();
		};
		const onWindowResize = (): void => applySize();
		frameWindow.addEventListener('resize', onWindowResize);
		removeWindowResize = (): void => frameWindow.removeEventListener('resize', onWindowResize);
		if (typeof ResizeObserver !== 'undefined') {
			resizeObserver = new ResizeObserver(() => applySize());
			resizeObserver.observe(container);
		}

		const updateHighlight = (path: string): void => {
			const incident = plan.aggregate
				? []
				: allEdges.filter((edge) => edge.source === path || edge.target === path);
			const buffers = buildEdgeSegments(
				sampleEdges(incident, plan.edgeLimit).map(toVisualEdge),
				positionOf,
				() => constants.palette.highlight,
			);
			highlightGeometry.setAttribute(
				'position',
				new Float32BufferAttribute(buffers.positions, 3),
			);
			highlightGeometry.setAttribute(
				'color',
				new Float32BufferAttribute(buffers.colors, 3),
			);
			highlightLines.visible = buffers.count > 0;
		};

		// Total focus: undefined is a no-op, an unknown path is ignored.
		const focus = (path?: string, immediate = false): void => {
			if (path === undefined) return;
			const position = positionOf(path);
			if (position === undefined) return;
			updateHighlight(path);
			const target: [number, number, number] = [position[0], position[1], position[2]];
			const nextOrbit: OrbitState = { ...orbit, target };
			orbit = nextOrbit;
			detachOrbit?.();
			detachOrbit = attachOrbit(canvas, orbit, applyOrbitState, constants.camera);
			const finalPosition = cameraPosition(nextOrbit);
			const duration = constants.camera.focusTweenMs;
			if (immediate || !Number.isFinite(duration) || duration <= 0) {
				focusAnimation = null;
				camera.position.set(finalPosition[0], finalPosition[1], finalPosition[2]);
				focusTarget.set(target[0], target[1], target[2]);
				camera.lookAt(focusTarget);
				return;
			}
			focusAnimation = {
				fromPosition: [camera.position.x, camera.position.y, camera.position.z],
				toPosition: finalPosition,
				fromTarget: [focusTarget.x, focusTarget.y, focusTarget.z],
				toTarget: target,
				start: now(),
				duration,
			};
		};
		focus(deps.focusPath?.(), true);

		// A successful retry replaces any stale failure or fallback text.
		container.textContent = '';
		viewport = document.createElement('div');
		viewport.className = 'sgh-3d-view';
		container.appendChild(viewport);
		viewport.appendChild(canvas);
		// The overlay sits after the canvas in DOM order and is positioned over
		// the scene by CSS. When the plan drops labels the layer stays but holds none.
		labelLayer = document.createElement('div');
		labelLayer.className = 'sgh-3d-labels';
		viewport.appendChild(labelLayer);
		applySize();
		const visibleLabelEntries = plan.dropLabels ? [] : labelEntries;
		detachLabels = renderLabels(labelLayer, visibleLabelEntries, constants.labels.maxLabels);
		const labelSpans = Array.from(labelLayer.querySelectorAll<HTMLElement>('.sgh-3d-label'));
		const labelItems = labelSpans.map((span, index) => ({
			span,
			path: visibleLabelEntries[index]!.path,
		}));
		const projected = new Vector3();
		const updateLabels = (): void => {
			if (labelItems.length === 0) return;
			camera.updateMatrixWorld();
			for (const item of labelItems) {
				const position = positionOf(item.path);
				if (position === undefined || width <= 0 || height <= 0) {
					item.span.classList.add('sgh-3d-label-hidden');
					continue;
				}
				projected.set(position[0], position[1], position[2]).project(camera);
				if (
					projected.z < -1 ||
					projected.z > 1 ||
					projected.x < -1 ||
					projected.x > 1 ||
					projected.y < -1 ||
					projected.y > 1
				) {
					item.span.classList.add('sgh-3d-label-hidden');
					continue;
				}
				const x = (projected.x * 0.5 + 0.5) * width;
				const y = (1 - (projected.y * 0.5 + 0.5)) * height;
				item.span.classList.remove('sgh-3d-label-hidden');
				item.span.style.transform = `translate(${x}px, ${y}px) translate(-50%, -50%)`;
			}
		};
		const advanceFocusAnimation = (): void => {
			if (focusAnimation === null) return;
			const elapsed = now() - focusAnimation.start;
			const progress = elapsed / focusAnimation.duration;
			const position = focusTween(
				focusAnimation.fromPosition,
				focusAnimation.toPosition,
				progress,
			);
			const target = focusTween(
				focusAnimation.fromTarget,
				focusAnimation.toTarget,
				progress,
			);
			camera.position.set(position[0], position[1], position[2]);
			focusTarget.set(target[0], target[1], target[2]);
			camera.lookAt(focusTarget);
			if (progress >= 1) focusAnimation = null;
		};
		const frame = (): void => {
			if (disposed) return;
			rafId = requestFrame(frame);
			advanceFocusAnimation();
			updateLabels();
			renderer.render(scene, camera);
		};
		updateLabels();
		renderer.render(scene, camera);
		rafId = requestFrame(frame);
		// Commit the tier only after the scene mounted and rendered successfully.
		lodState.previousTier = plan.tier;

		return { focus, dispose: cleanup };
	} catch (error) {
		cleanup();
		throw error;
	}
}
