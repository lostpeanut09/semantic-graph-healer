/**
 * Note-only graph view: one immutable snapshot with sorted adjacency and O(1)
 * degrees, built once per detection pass from the worker's AnalysisState.
 *
 * Attachments (image, PDF, any non-note target) and self-links are filtered
 * here, so no detector has to remember Pitfalls 4 and 15.
 */
import type { TypedEdge } from '../../model/graph';
import type { GraphStats } from '../../ports/graphEngine';
import { compareCodeUnits } from './id';

/** The minimal graph state a view is built from; AnalysisState satisfies it structurally. */
export interface GraphSource {
	readonly noteEdges: ReadonlyMap<string, readonly TypedEdge[]>;
	readonly outAdjacency: ReadonlyMap<string, ReadonlySet<string>>;
	readonly inAdjacency: ReadonlyMap<string, ReadonlySet<string>>;
}

/** Note-only adjacency with O(1) degrees and sorted neighbor lists. */
export interface GraphView {
	readonly stats: GraphStats;
	readonly sortedNotes: readonly string[];
	readonly logicalEdgeCount: number;
	isNote(path: string): boolean;
	out(path: string): readonly string[];
	in(path: string): readonly string[];
	outDegree(path: string): number;
	inDegree(path: string): number;
	edgesFrom(path: string): readonly TypedEdge[];
}

const EMPTY_PATHS: readonly string[] = Object.freeze([]);
const EMPTY_EDGES: readonly TypedEdge[] = Object.freeze([]);

/**
 * Builds the view in one pass: sorted notes, note-only unique sorted out/in
 * adjacency, logical edge count, and raw graph counters.
 */
export function createGraphView(source: GraphSource): GraphView {
	const notePaths = [...source.noteEdges.keys()].sort(compareCodeUnits);
	const noteSet = new Set(notePaths);

	const outMap = new Map<string, readonly string[]>();
	let logicalEdgeCount = 0;
	for (const path of notePaths) {
		const outgoing = [...(source.outAdjacency.get(path) ?? [])]
			.filter((target) => target !== path && noteSet.has(target))
			.sort(compareCodeUnits);
		outMap.set(path, Object.freeze(outgoing));
		logicalEdgeCount += outgoing.length;
	}

	const inMap = new Map<string, readonly string[]>();
	for (const path of notePaths) {
		const incoming = [...(source.inAdjacency.get(path) ?? [])]
			.filter((origin) => origin !== path && noteSet.has(origin))
			.sort(compareCodeUnits);
		inMap.set(path, Object.freeze(incoming));
	}

	let edges = 0;
	let unresolved = 0;
	for (const list of source.noteEdges.values()) {
		edges += list.length;
		for (const edge of list) {
			if (edge.target === null) unresolved += 1;
		}
	}

	return {
		stats: { nodes: notePaths.length, edges, unresolved },
		sortedNotes: Object.freeze(notePaths),
		logicalEdgeCount,
		isNote: (path) => noteSet.has(path),
		out: (path) => outMap.get(path) ?? EMPTY_PATHS,
		in: (path) => inMap.get(path) ?? EMPTY_PATHS,
		outDegree: (path) => outMap.get(path)?.length ?? 0,
		inDegree: (path) => inMap.get(path)?.length ?? 0,
		edgesFrom: (path) => source.noteEdges.get(path) ?? EMPTY_EDGES,
	};
}
