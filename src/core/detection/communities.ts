/**
 * Deterministic community partition: modularity local moving (Louvain's first
 * phase) over the undirected note projection, then canonical relabeling.
 *
 * Phase 6 (ANL-03) swaps a real Louvain in behind the same context field, so a
 * detector never owns clustering (05-RESEARCH Open Question 1). Everything here
 * is integer and order-independent: notes are swept in code-unit order, gains
 * are compared exactly, ties break on the smallest member path, and the final
 * labels depend only on the graph, never on insertion order (Pitfall 9).
 */
import type { GraphView } from './graphView';
import { compareCodeUnits } from './id';

/** Hard cap on local-moving sweeps; a sweep with no move ends the loop earlier. */
export const MAX_COMMUNITY_PASSES = 100;

/** The undirected note projection: deduped neighbours, degrees and the edge count. */
interface Projection {
	readonly adjacency: ReadonlyMap<string, readonly string[]>;
	readonly degree: ReadonlyMap<string, number>;
	readonly edgeCount: number;
}

/**
 * Builds the undirected note-only projection from out + in. `GraphView` already
 * drops self-links and non-note targets, so the union only has to dedupe: every
 * edge then contributes exactly two to the degree sum.
 */
function project(graph: GraphView): Projection {
	const adjacency = new Map<string, readonly string[]>();
	const degree = new Map<string, number>();
	let degreeSum = 0;
	for (const note of graph.sortedNotes) {
		const neighbors = [...new Set([...graph.out(note), ...graph.in(note)])].sort(compareCodeUnits);
		adjacency.set(note, neighbors);
		degree.set(note, neighbors.length);
		degreeSum += neighbors.length;
	}
	return { adjacency, degree, edgeCount: degreeSum / 2 };
}

/** Mutable per-community bookkeeping during local moving. */
interface CommunityState {
	sumDegree: number;
	readonly members: Set<string>;
	smallest: string;
}

/**
 * The modularity local-moving partition of the note projection.
 *
 * Every note starts alone; each sweep tries to move it into the neighbouring
 * community with the best exact modularity gain. The gain is compared in
 * integers: the insertion score is `weight(C)·2m − k·ΣC` and the stay score
 * uses the removal-adjusted `weight(A)·2m − k·(ΣA − k)`, which is exactly 2m²
 * times the modularity delta - comparing against it (not A's raw insertion
 * score) is what stops two communities from swapping a note forever.
 */
export function detectCommunities(graph: GraphView): Map<string, number> {
	const { adjacency, degree, edgeCount } = project(graph);
	const labels = new Map<string, string>();
	for (const note of graph.sortedNotes) labels.set(note, note);
	if (edgeCount === 0) return canonicalizeLabels(labels);

	const communities = new Map<string, CommunityState>();
	for (const note of graph.sortedNotes) {
		communities.set(note, {
			sumDegree: degree.get(note) ?? 0,
			members: new Set([note]),
			smallest: note,
		});
	}
	const twoM = 2 * edgeCount;

	for (let pass = 0; pass < MAX_COMMUNITY_PASSES; pass++) {
		let moved = false;
		for (const note of graph.sortedNotes) {
			const own = labels.get(note) ?? note;
			const ownState = communities.get(own);
			if (ownState === undefined) continue;

			const weights = new Map<string, number>();
			for (const neighbor of adjacency.get(note) ?? []) {
				const label = labels.get(neighbor) ?? neighbor;
				weights.set(label, (weights.get(label) ?? 0) + 1);
			}
			const noteDegree = degree.get(note) ?? 0;
			const stay =
				(weights.get(own) ?? 0) * twoM - noteDegree * (ownState.sumDegree - noteDegree);
			let best = own;
			let bestScore = stay;
			const candidates = [...weights.keys()]
				.filter((candidate) => candidate !== own)
				.sort((a, b) =>
					compareCodeUnits(communities.get(a)?.smallest ?? a, communities.get(b)?.smallest ?? b),
				);
			for (const candidate of candidates) {
				const state = communities.get(candidate);
				if (state === undefined) continue;
				const score = (weights.get(candidate) ?? 0) * twoM - noteDegree * state.sumDegree;
				const winsTie =
					score === bestScore &&
					best !== own &&
					compareCodeUnits(state.smallest, communities.get(best)?.smallest ?? best) < 0;
				if (score > bestScore || winsTie) {
					best = candidate;
					bestScore = score;
				}
			}
			// Only a strictly better score moves the note: an equal one keeps it put.
			if (best === own || bestScore <= stay) continue;
			const target = communities.get(best);
			if (target === undefined) continue;

			ownState.sumDegree -= noteDegree;
			target.sumDegree += noteDegree;
			ownState.members.delete(note);
			target.members.add(note);
			if (compareCodeUnits(note, target.smallest) < 0) target.smallest = note;
			if (ownState.smallest === note) {
				let next: string | null = null;
				for (const member of ownState.members) {
					if (next === null || compareCodeUnits(member, next) < 0) next = member;
				}
				// An emptied community retires; no label points at it any more.
				if (next === null) communities.delete(own);
				else ownState.smallest = next;
			}
			labels.set(note, best);
			moved = true;
		}
		if (!moved) break;
	}
	return canonicalizeLabels(labels);
}

/**
 * Canonical relabeling: groups are ordered by their smallest member path and
 * numbered 0..k-1, so a community index never depends on discovery order.
 */
export function canonicalizeLabels(labels: ReadonlyMap<string, string>): Map<string, number> {
	const groups = new Map<string, string[]>();
	for (const [note, label] of labels) {
		const members = groups.get(label);
		if (members === undefined) groups.set(label, [note]);
		else members.push(note);
	}
	const ordered = [...groups.values()].map((members) => members.sort(compareCodeUnits));
	ordered.sort((a, b) => compareCodeUnits(a[0] ?? '', b[0] ?? ''));
	const canonical = new Map<string, number>();
	ordered.forEach((members, index) => {
		for (const member of members) canonical.set(member, index);
	});
	return canonical;
}
