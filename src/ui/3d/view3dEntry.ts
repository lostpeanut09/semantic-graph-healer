/**
 * The lazy 3D payload entry: everything here may value-import three, because
 * this module is reached only through `await import('./view3dEntry')` from the
 * eager ItemView. The module-scope evaluation record is the test-visible hook
 * that proves the boundary (see lazyState.ts).
 */
import type { TopologicalMetricRecord } from '../../core/detection/types';
import type { ChunkOptions } from '../../core/index/yieldToMain';
import type { ThreeDConstants } from './constants';
import type { LoadedGraph } from './graphData';
import { recordLazyEntryEvaluation } from './lazyState';
import type { RendererFactory } from './rendererPort';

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
	recordLazyEntryEvaluation: () => void;
}

/** One mounted 3D view: focus is total, dispose is idempotent. */
export interface View3dHandle {
	focus(path?: string): void;
	dispose(): void;
}

/** Mounts the 3D scene into `container`; the caller owns container and handle. */
export async function openView3d(
	_container: HTMLElement,
	_deps: View3dDeps,
): Promise<View3dHandle> {
	return { focus: () => undefined, dispose: () => undefined };
}
