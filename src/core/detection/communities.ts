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
 * The modularity partition of the note projection.
 *
 * Level 0 is the unweighted projection; local moving runs on weighted graphs so
 * the same exact integer comparison serves every aggregation level (06-RESEARCH
 * Louvain aggregation). The final labels are canonical: contiguous 0..k-1 by
 * smallest member path.
 */
export function detectCommunities(graph: GraphView): Map<string, number> {
	const projection = projectUndirected(graph);
	return canonicalizeLabels(localMoving(levelZero(projection)));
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
