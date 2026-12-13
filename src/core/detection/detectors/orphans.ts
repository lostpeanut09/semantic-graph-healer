/**
 * DET-01 Orphan: a note with no resolved incident edge to another note.
 *
 * Self-links and unresolved links do not count, and attachment targets are
 * never neighbors (05-RESEARCH Pitfalls 4, 6 and 15).
 */
import type { GraphView } from '../graphView';
import { findingId } from '../id';
import type { DetectionContext, Detector, Finding } from '../types';

/** Adds one undirected hierarchy neighbor pair in one pass. */
function addNeighbor(map: Map<string, Set<string>>, key: string, value: string): void {
	let set = map.get(key);
	if (!set) {
		set = new Set();
		map.set(key, set);
	}
	set.add(value);
}

/**
 * Notes joined by a hierarchy edge in either direction, built in one pass over
 * the raw edges; used only when the hierarchy edge filter is active.
 */
function hierarchyNeighbors(
	graph: GraphView,
	hierarchyKeys: readonly string[],
): ReadonlyMap<string, ReadonlySet<string>> {
	const keys = new Set(hierarchyKeys);
	const neighbors = new Map<string, Set<string>>();
	for (const path of graph.sortedNotes) {
		for (const edge of graph.edgesFrom(path)) {
			const target = edge.target;
			if (target === null || target === path || !graph.isNote(target)) continue;
			if (edge.provenanceKey === undefined || !keys.has(edge.provenanceKey)) continue;
			addNeighbor(neighbors, path, target);
			addNeighbor(neighbors, target, path);
		}
	}
	return neighbors;
}

/** The orphan detector: one finding per note with zero note-only neighbors. */
export const orphans: Detector = {
	id: 'orphan',
	detect(context: DetectionContext): Finding[] {
		const { graph, constants, options } = context;
		const hierarchy =
			options.orphanEdgeFilter === 'hierarchy'
				? hierarchyNeighbors(graph, constants.hierarchyKeys)
				: null;
		const findings: Finding[] = [];
		for (const path of graph.sortedNotes) {
			const connected =
				hierarchy !== null
					? (hierarchy.get(path)?.size ?? 0) > 0
					: graph.outDegree(path) + graph.inDegree(path) > 0;
			if (connected) continue;
			findings.push({
				id: findingId('orphan', '', [path]),
				kind: 'orphan',
				confidence: constants.confidences.orphan,
				notes: [path],
				explanation: 'This note has no resolved links to or from another note.',
				suggestion: { kind: 'reconnect-orphan', payload: { note: path } },
			});
		}
		return findings;
	},
};
