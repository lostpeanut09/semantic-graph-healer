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
import { compareCodeUnits } from '../../core/detection/id';
import { createGraphView, type GraphView } from '../../core/detection/graphView';
import type { TopologicalMetricRecord } from '../../core/detection/types';
import { runChunked, type ChunkOptions } from '../../core/index/yieldToMain';
import type { Result } from '../../model/errors';
import type { TypedEdge } from '../../model/graph';
import { THREE_D_CONSTANTS } from './constants';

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

/**
 * Builds a bounded GraphView on the main thread from the metadata port, in
 * chunks. Paths are canonically sorted before the cap is applied, so the kept
 * set is deterministic; one unreadable path is a counted skip, never a throw
 * (T-11-06). The source is assembled only - createGraphView still filters
 * self-links and non-note targets.
 */
export async function loadGraphData(deps: GraphDataDeps): Promise<LoadedGraph> {
	const paths = listPaths(deps.files).sort(compareCodeUnits);
	const kept = paths.slice(0, capOf(deps.maxNodes ?? THREE_D_CONSTANTS.caps.maxNodes));
	const truncatedNotes = paths.length - kept.length;

	const noteEdges = new Map<string, readonly TypedEdge[]>();
	const outAdjacency = new Map<string, Set<string>>();
	const inAdjacency = new Map<string, Set<string>>();
	let skippedPaths = 0;

	await runChunked(
		kept,
		(path) => {
			try {
				const result = deps.edgesForPath(path);
				if (!result.ok || !Array.isArray(result.value)) {
					skippedPaths += 1;
					return;
				}
				const edges: TypedEdge[] = result.value;
				// The edge list is kept whole (createGraphView needs it for stats);
				// only resolved targets seed adjacency. The read path is the source
				// key: the port contract is "edges for this path".
				const targets: string[] = [];
				for (const edge of edges) {
					if (typeof edge.target === 'string') targets.push(edge.target);
				}
				noteEdges.set(path, edges);
				for (const target of targets) {
					addTarget(outAdjacency, path, target);
					addTarget(inAdjacency, target, path);
				}
			} catch {
				noteEdges.delete(path);
				skippedPaths += 1;
			}
		},
		deps.chunk,
	);

	return {
		view: createGraphView({ noteEdges, outAdjacency, inAdjacency }),
		skippedPaths,
		truncatedNotes,
	};
}

/** Path -> community id from the last detection report; empty when none has run. */
export function communityByPath(
	metrics: readonly TopologicalMetricRecord[] | null | undefined,
): ReadonlyMap<string, number | null> {
	const byPath = new Map<string, number | null>();
	if (metrics == null) return byPath;
	// Report order is canonical, so a repeated path resolves to its last row.
	for (const row of metrics) byPath.set(row.path, row.community);
	return byPath;
}

/** The string paths the file list yields; a malformed or throwing list reads as empty. */
function listPaths(files: () => readonly string[]): string[] {
	try {
		const listed = files();
		return Array.isArray(listed)
			? listed.filter((path): path is string => typeof path === 'string')
			: [];
	} catch {
		return [];
	}
}

/** Normalizes the load cap: non-finite and non-positive values read nothing. */
function capOf(maxNodes: number): number {
	return Number.isFinite(maxNodes) && maxNodes > 0 ? Math.floor(maxNodes) : 0;
}

function addTarget(adjacency: Map<string, Set<string>>, key: string, value: string): void {
	const set = adjacency.get(key);
	if (set === undefined) adjacency.set(key, new Set([value]));
	else set.add(value);
}
