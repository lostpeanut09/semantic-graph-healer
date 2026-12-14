/**
 * Deterministic community partition: Louvain local moving over the undirected
 * note projection, then canonical relabeling.
 *
 * Phase 6 (ANL-03) swaps a real Louvain in behind the same context field, so a
 * detector never owns clustering (05-RESEARCH Open Question 1). Everything here
 * is integer and order-independent: notes are swept in code-unit order, gains
 * are compared exactly, ties break on the smallest member path, and the final
 * labels depend only on the graph, never on insertion order (Pitfall 9).
 */
import type { GraphView } from './graphView';
import { compareCodeUnits } from './id';
import { projectUndirected, type UndirectedProjection } from '../analysis/projection';

/** Hard cap on local-moving sweeps; a sweep with no move ends the loop earlier. */
export const MAX_COMMUNITY_PASSES = 100;

/** Hard cap on aggregation levels; a level that does not improve modularity ends the loop earlier. */
export const MAX_LOUVAIN_LEVELS = 10;

/**
 * A weighted undirected graph as local moving reads it: sorted adjacency, the
 * weighted degree (self-loops counted twice), the self-loop weight per node and
 * the total weight 2m.
 */
export interface WeightedGraph {
	readonly adjacency: ReadonlyMap<string, readonly { target: string; weight: number }[]>;
	readonly degree: ReadonlyMap<string, number>;
	readonly selfLoop: ReadonlyMap<string, number>;
	readonly totalWeight: number;
}

/** Mutable per-community bookkeeping during local moving. */
interface CommunityState {
	sumDegree: number;
	readonly members: Set<string>;
	smallest: string;
}

/** Level 0: the note projection as a weighted graph - weight 1 per edge, no self-loops. */
function levelZero(projection: UndirectedProjection): WeightedGraph {
	const adjacency = new Map<string, readonly { target: string; weight: number }[]>();
	for (const [note, neighbors] of projection.adjacency) {
		adjacency.set(
			note,
			neighbors.map((target) => ({ target, weight: 1 })),
		);
	}
	const selfLoop = new Map<string, number>();
	for (const note of adjacency.keys()) selfLoop.set(note, 0);
	return {
		adjacency,
		degree: projection.degree,
		selfLoop,
		totalWeight: 2 * projection.edgeCount,
	};
}

/**
 * One local-moving phase on a weighted graph.
 *
 * Every node starts alone; each sweep tries to move it into the neighbouring
 * community with the best exact modularity gain. The gain is compared in
 * integers: with `k` the node's weighted degree (self-loops counted twice) and
 * `s` its self-loop weight, the insertion score into C is `(w(C) + s)·2m − k·ΣC`
 * and the removal-adjusted stay score is `(w(A) + s)·2m − k·(ΣA − k)` - exactly
 * 2m² times the modularity delta. The self-loop appears on both sides, so it
 * cancels instead of biasing the move, while its doubled contribution to `k`
 * still makes a densely self-linked node harder to pull out.
 */
export function localMoving(
	graph: WeightedGraph,
	constants?: { maxPasses: number },
): Map<string, string> {
	const maxPasses = constants?.maxPasses ?? MAX_COMMUNITY_PASSES;
	const nodes = [...graph.adjacency.keys()].sort(compareCodeUnits);
	const labels = new Map<string, string>();
	for (const node of nodes) labels.set(node, node);

	const communities = new Map<string, CommunityState>();
	for (const node of nodes) {
		communities.set(node, {
			sumDegree: graph.degree.get(node) ?? 0,
			members: new Set([node]),
			smallest: node,
		});
	}
	const twoM = graph.totalWeight;

	for (let pass = 0; pass < maxPasses; pass++) {
		let moved = false;
		for (const node of nodes) {
			const own = labels.get(node) ?? node;
			const ownState = communities.get(own);
			if (ownState === undefined) continue;

			const weights = new Map<string, number>();
			for (const entry of graph.adjacency.get(node) ?? []) {
				const label = labels.get(entry.target) ?? entry.target;
				weights.set(label, (weights.get(label) ?? 0) + entry.weight);
			}
			const noteDegree = graph.degree.get(node) ?? 0;
			const selfLoop = graph.selfLoop.get(node) ?? 0;
			const stay =
				((weights.get(own) ?? 0) + selfLoop) * twoM - noteDegree * (ownState.sumDegree - noteDegree);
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
				const score = ((weights.get(candidate) ?? 0) + selfLoop) * twoM - noteDegree * state.sumDegree;
				// Candidates are visited smallest-first, so a strict comparison keeps the
				// earlier (smaller) community on a tie by construction.
				if (score > bestScore) {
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
			ownState.members.delete(node);
			target.members.add(node);
			if (compareCodeUnits(node, target.smallest) < 0) target.smallest = node;
			if (ownState.smallest === node) {
				let next: string | null = null;
				for (const member of ownState.members) {
					if (next === null || compareCodeUnits(member, next) < 0) next = member;
				}
				// An emptied community retires; no label points at it any more.
				if (next === null) communities.delete(own);
				else ownState.smallest = next;
			}
			labels.set(node, best);
			moved = true;
		}
		if (!moved) break;
	}
	return labels;
}

/**
 * Newman modularity of one partition, accumulated in doubled integer terms and
 * scaled once at the end: `Q = sum(2·l_c·2m − d_c²) / (2m)²`. Used only for the
 * level-stop comparison, never to decide a move.
 */
export function modularityOf(graph: WeightedGraph, labels: ReadonlyMap<string, string>): number {
	const twoM = graph.totalWeight;
	if (twoM === 0) return 0;
	const internalTwice = new Map<string, number>();
	const degreeSum = new Map<string, number>();
	for (const node of graph.adjacency.keys()) {
		const label = labels.get(node) ?? node;
		internalTwice.set(label, (internalTwice.get(label) ?? 0) + 2 * (graph.selfLoop.get(node) ?? 0));
		degreeSum.set(label, (degreeSum.get(label) ?? 0) + (graph.degree.get(node) ?? 0));
	}
	for (const [node, edges] of graph.adjacency) {
		const label = labels.get(node) ?? node;
		for (const edge of edges) {
			if ((labels.get(edge.target) ?? edge.target) !== label) continue;
			internalTwice.set(label, (internalTwice.get(label) ?? 0) + edge.weight);
		}
	}
	let numerator = 0;
	for (const [label, degree] of degreeSum) {
		numerator += (internalTwice.get(label) ?? 0) * twoM - degree * degree;
	}
	return numerator / (twoM * twoM);
}

/**
 * Collapses one partition into super-nodes: id = smallest member path, adjacency
 * weights summed across communities, self-loop = internal weight, weighted degree
 * = sum of member degrees (self-loops counted twice), members sorted by code units.
 */
export function aggregateLevel(
	graph: WeightedGraph,
	labels: ReadonlyMap<string, string>,
): { graph: WeightedGraph; members: ReadonlyMap<string, readonly string[]> } {
	const members = new Map<string, string[]>();
	for (const node of graph.adjacency.keys()) {
		const label = labels.get(node) ?? node;
		const list = members.get(label);
		if (list === undefined) members.set(label, [node]);
		else list.push(node);
	}
	for (const list of members.values()) list.sort(compareCodeUnits);
	const supernodeOf = new Map<string, string>();
	for (const [label, list] of members) supernodeOf.set(label, list[0] ?? label);

	const adjacency = new Map<string, Map<string, number>>();
	const selfLoopTwice = new Map<string, number>();
	const degree = new Map<string, number>();
	for (const id of supernodeOf.values()) {
		adjacency.set(id, new Map());
		selfLoopTwice.set(id, 0);
		degree.set(id, 0);
	}
	for (const [node, edges] of graph.adjacency) {
		const id = supernodeOf.get(labels.get(node) ?? node) ?? node;
		degree.set(id, (degree.get(id) ?? 0) + (graph.degree.get(node) ?? 0));
		selfLoopTwice.set(id, (selfLoopTwice.get(id) ?? 0) + 2 * (graph.selfLoop.get(node) ?? 0));
		for (const edge of edges) {
			const targetId = supernodeOf.get(labels.get(edge.target) ?? edge.target) ?? edge.target;
			if (targetId === id) {
				// Each internal edge is seen from both ends: two half-weights make one weight.
				selfLoopTwice.set(id, (selfLoopTwice.get(id) ?? 0) + edge.weight);
				continue;
			}
			adjacency.get(id)?.set(targetId, (adjacency.get(id)?.get(targetId) ?? 0) + edge.weight);
		}
	}

	const weightedAdjacency = new Map<string, readonly { target: string; weight: number }[]>();
	const selfLoop = new Map<string, number>();
	for (const [id, row] of adjacency) {
		weightedAdjacency.set(
			id,
			[...row]
				.map(([target, weight]) => ({ target, weight }))
				.sort((a, b) => compareCodeUnits(a.target, b.target)),
		);
		selfLoop.set(id, (selfLoopTwice.get(id) ?? 0) / 2);
	}
	const totalWeight = [...degree.values()].reduce((sum, value) => sum + value, 0);
	// Members are keyed by the super-node id, not the old label, so a caller can map
	// an original note straight to its current node.
	const aggregatedMembers = new Map<string, readonly string[]>();
	for (const [label, list] of members) aggregatedMembers.set(supernodeOf.get(label) ?? label, list);
	return {
		graph: { adjacency: weightedAdjacency, degree, selfLoop, totalWeight },
		members: aggregatedMembers,
	};
}

/**
 * The modularity partition of the note projection.
 *
 * Level 0 is the unweighted projection; each further level aggregates the
 * accepted partition and runs local moving again, and a level is kept only when
 * its modularity is strictly higher (and only below MAX_LOUVAIN_LEVELS). The
 * final labels are canonical: contiguous 0..k-1 by smallest member path.
 */
export function detectCommunities(graph: GraphView): Map<string, number> {
	const projection = projectUndirected(graph);
	let current = levelZero(projection);
	let labels = localMoving(current);
	let best = modularityOf(current, labels);
	let membership = new Map<string, string>();
	for (const note of graph.sortedNotes) membership.set(note, note);

	let level = 0;
	while (level + 1 < MAX_LOUVAIN_LEVELS) {
		const aggregated = aggregateLevel(current, labels);
		const aggregatedLabels = localMoving(aggregated.graph);
		const modularity = modularityOf(aggregated.graph, aggregatedLabels);
		// Only a strictly better partition is accepted: an equal level is dropped.
		if (!(modularity > best)) break;
		best = modularity;

		const supernodeOf = new Map<string, string>();
		for (const [id, list] of aggregated.members) {
			for (const member of list) supernodeOf.set(member, id);
		}
		const nextMembership = new Map<string, string>();
		for (const [note, currentId] of membership) {
			nextMembership.set(note, supernodeOf.get(currentId) ?? currentId);
		}
		membership = nextMembership;
		current = aggregated.graph;
		labels = aggregatedLabels;
		level += 1;
	}

	const finalLabels = new Map<string, string>();
	for (const note of graph.sortedNotes) {
		const supernode = membership.get(note) ?? note;
		finalLabels.set(note, labels.get(supernode) ?? supernode);
	}
	return canonicalizeLabels(finalLabels);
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
