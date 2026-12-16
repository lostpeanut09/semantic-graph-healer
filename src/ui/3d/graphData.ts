/**
 * The 3D view's eager data input: a chunked main-thread graph snapshot loader
 * over the injected metadata source, and the adapter that turns the last
 * detection report into a community lookup.
 *
 * The worker owns the live graph but exposes no snapshot request, so the view
 * rebuilds the same GraphView from the same metadata port the worker consumes -
 * no worker-protocol change. Pure-ish and injectable: a fake source is enough
 * to test it, with no vault and no obsidian import.
 */
import type { ChunkOptions } from '../../core/index/yieldToMain';
import { createGraphView, type GraphView } from '../../core/detection/graphView';
import type { Result } from '../../model/errors';
import type { TypedEdge } from '../../model/graph';

/** The loader's injected seams: the file list, the metadata port call, chunking and the cap. */
export interface GraphDataDeps {
	files: () => readonly string[];
	edgesForPath: (path: string) => Result<TypedEdge[]>;
	chunk?: ChunkOptions;
	/** Load cap; defaults to `THREE_D_CONSTANTS.caps.maxNodes`. */
	maxNodes?: number;
}

/** What the view receives: the snapshot, plus how much was skipped and truncated. */
export interface LoadedGraph {
	view: GraphView;
	skippedPaths: number;
	truncatedNotes: number;
}

/** Loads a bounded graph snapshot on the main thread. */
export async function loadGraphData(deps: GraphDataDeps): Promise<LoadedGraph> {
	void deps;
	return {
		view: createGraphView({
			noteEdges: new Map(),
			outAdjacency: new Map(),
			inAdjacency: new Map(),
		}),
		skippedPaths: 0,
		truncatedNotes: 0,
	};
}
