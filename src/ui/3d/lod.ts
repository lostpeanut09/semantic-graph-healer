/**
 * Data-level level of detail for the 3D view: tier selection with hysteresis,
 * the drop order, stable edge sampling and community aggregation.
 *
 * Pure functions only: every threshold, rank and cap is injected from
 * THREE_D_CONSTANTS, so each tier boundary and sampling order is testable
 * without a GPU.
 */
import { compareCodeUnits } from '../../core/detection/id';
import type { EdgeKind, TypedEdge } from '../../model/graph';
import { THREE_D_CONSTANTS, type LodConstants } from './constants';

/** The three detail tiers, from richest to most aggregated. */
export type LodTier = 'full' | 'reduced' | 'aggregated';

const TIER_ORDER: readonly LodTier[] = Object.freeze(['full', 'reduced', 'aggregated']);

/** The counts a tier decision reads; both are clamped before use. */
export interface LodCounts {
	readonly nodeCount: number;
	readonly edgeCount: number;
}

/** Non-finite and negative values read as zero, the same discipline virtualList follows. */
function finiteNonNegative(value: number): number {
	return Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * Picks the detail tier from the clamped counts.
 *
 * With no previous tier the plain thresholds decide. With a previous tier,
 * entering a higher one requires crossing `threshold * (1 + ratio)` and leaving
 * one requires dropping below `threshold * (1 - ratio)`, so a count hovering on
 * a boundary cannot flip the tier back and forth. The work is a fixed function
 * of a few numbers - never of graph size (T-11-03).
 */
export function selectTier(
	counts: LodCounts,
	previous: LodTier | null,
	constants: LodConstants = THREE_D_CONSTANTS.lod,
): LodTier {
	const count = Math.max(finiteNonNegative(counts.nodeCount), finiteNonNegative(counts.edgeCount));
	const thresholds = [
		finiteNonNegative(constants.fullMaxNodes),
		finiteNonNegative(constants.reducedMaxNodes),
	];

	let plain = 0;
	while (plain < thresholds.length && count > thresholds[plain]!) plain += 1;
	if (previous === null) return TIER_ORDER[plain]!;

	const ratio = finiteNonNegative(constants.hysteresisRatio);
	let tier = Math.max(0, TIER_ORDER.indexOf(previous));
	// Upward: enter the next tier only above the entry margin.
	while (tier < plain && count > thresholds[tier]! * (1 + ratio)) tier += 1;
	// Downward: leave the current tier only below the leave margin.
	while (tier > plain && count < thresholds[tier - 1]! * (1 - ratio)) tier -= 1;
	return TIER_ORDER[tier]!;
}

/** What one LOD tier keeps: the tier plus the switches and caps it implies. */
export interface LodPlan {
	readonly tier: LodTier;
	readonly dropLabels: boolean;
	readonly aggregate: boolean;
	readonly nodeLimit: number;
	readonly edgeLimit: number;
}

/**
 * The full drop order as data: labels first, then edges by priority, then
 * aggregation by community. The caps are the hard resource guard every tier
 * shares, so the plan's output can never exceed them.
 */
export function planLod(
	counts: LodCounts,
	previous: LodTier | null,
	constants: LodConstants = THREE_D_CONSTANTS.lod,
): LodPlan {
	const tier = selectTier(counts, previous, constants);
	return {
		tier,
		dropLabels: tier !== 'full',
		aggregate: tier === 'aggregated',
		nodeLimit: Math.floor(finiteNonNegative(constants.maxVisibleNodes)),
		edgeLimit: Math.floor(finiteNonNegative(constants.maxVisibleEdges)),
	};
}

/** Confidence as a sortable number: non-finite values rank lowest, never break totality. */
function confidenceOrder(value: number): number {
	return Number.isFinite(value) ? value : Number.NEGATIVE_INFINITY;
}

/** The endpoint a priority tie-break reads: the resolved target, else the linktext. */
function edgeTargetKey(edge: TypedEdge): string {
	return edge.target ?? edge.linktext;
}

/** The kind's rank, with an unknown kind ranked last instead of NaN. */
function kindOrder(kind: EdgeKind, kindRank: Readonly<Record<EdgeKind, number>>): number {
	const rank = kindRank[kind];
	return Number.isFinite(rank) ? rank : Number.MAX_SAFE_INTEGER;
}

/**
 * The one total edge priority: trustworthiness (kind rank), then confidence
 * descending, then source, then target-or-linktext, then the remaining fields
 * only so no two distinct edges ever compare equal. Every string comparison is
 * by code units - never localeCompare - so the order is reproducible.
 */
export function compareEdgePriority(
	a: TypedEdge,
	b: TypedEdge,
	kindRank: Readonly<Record<EdgeKind, number>> = THREE_D_CONSTANTS.edgePriority.kindRank,
): number {
	return (
		kindOrder(a.kind, kindRank) - kindOrder(b.kind, kindRank) ||
		confidenceOrder(b.confidence) - confidenceOrder(a.confidence) ||
		compareCodeUnits(a.source, b.source) ||
		compareCodeUnits(edgeTargetKey(a), edgeTargetKey(b)) ||
		compareCodeUnits(a.linktext, b.linktext) ||
		compareCodeUnits(a.provenance, b.provenance) ||
		Number(a.resolved) - Number(b.resolved) ||
		compareCodeUnits(a.unresolvedKind ?? '', b.unresolvedKind ?? '')
	);
}

/** Restores the worst-first heap invariant (the root is the lowest-priority kept edge). */
function siftUp(heap: TypedEdge[], index: number): void {
	while (index > 0) {
		const parent = (index - 1) >> 1;
		if (compareEdgePriority(heap[index]!, heap[parent]!) <= 0) return;
		[heap[index], heap[parent]] = [heap[parent]!, heap[index]!];
		index = parent;
	}
}

/** Restores the worst-first heap invariant after the root was replaced. */
function siftDown(heap: TypedEdge[], index: number): void {
	const length = heap.length;
	for (;;) {
		const left = index * 2 + 1;
		const right = left + 1;
		let worst = index;
		if (left < length && compareEdgePriority(heap[left]!, heap[worst]!) > 0) worst = left;
		if (right < length && compareEdgePriority(heap[right]!, heap[worst]!) > 0) worst = right;
		if (worst === index) return;
		[heap[index], heap[worst]] = [heap[worst]!, heap[index]!];
		index = worst;
	}
}

/**
 * The `limit` highest-priority edges in priority order. A bounded worst-first
 * heap keeps memory proportional to the cap, never to the input: each edge is
 * compared once against the current worst kept one.
 */
export function sampleEdges(edges: readonly TypedEdge[], limit: number): readonly TypedEdge[] {
	const bounded = Math.floor(finiteNonNegative(limit));
	if (bounded === 0 || edges.length === 0) return Object.freeze([]);

	const heap: TypedEdge[] = [];
	for (const edge of edges) {
		if (heap.length < bounded) {
			heap.push(edge);
			siftUp(heap, heap.length - 1);
		} else if (compareEdgePriority(edge, heap[0]!) < 0) {
			heap[0] = edge;
			siftDown(heap, 0);
		}
	}
	return Object.freeze(heap.sort(compareEdgePriority));
}

/** One aggregated node per community bucket. */
export interface AggregateNode {
	readonly key: string;
	readonly community: number | null;
	readonly memberCount: number;
}

/** One collapsed edge between two buckets, weighted by the edges it represents. */
export interface AggregateEdge {
	readonly source: string;
	readonly target: string;
	readonly weight: number;
}

const UNASSIGNED_KEY = 'unassigned';

/** Stable bucket key: a community id, or one shared bucket for null/unknown members. */
export function aggregateBucketKey(community: number | null): string {
	return community === null ? UNASSIGNED_KEY : `community:${community}`;
}

/**
 * Collapses the graph by community: one node per bucket (member count summed),
 * inter-community edges merged into weighted undirected pairs, both outputs
 * canonically ordered and capped. Permuting the input never changes the result.
 */
export function aggregateByCommunity(
	nodes: readonly string[],
	edges: readonly TypedEdge[],
	communityByPath: ReadonlyMap<string, number | null>,
	limit: number,
	constants: LodConstants = THREE_D_CONSTANTS.lod,
): { readonly nodes: readonly AggregateNode[]; readonly edges: readonly AggregateEdge[] } {
	const nodeLimit = Math.floor(finiteNonNegative(constants.maxVisibleNodes));
	const edgeLimit = Math.min(
		Math.floor(finiteNonNegative(limit)),
		Math.floor(finiteNonNegative(constants.maxVisibleEdges)),
	);

	const members = new Map<string, AggregateNode>();
	for (const path of nodes) {
		const community = communityByPath.get(path) ?? null;
		const key = aggregateBucketKey(community);
		const existing = members.get(key);
		members.set(
			key,
			existing
				? { key, community: existing.community, memberCount: existing.memberCount + 1 }
				: { key, community, memberCount: 1 },
		);
	}

	// Keep the largest buckets when over the cap, then emit them canonically.
	const ranked = [...members.values()].sort(
		(a, b) => b.memberCount - a.memberCount || compareCodeUnits(a.key, b.key),
	);
	const kept = ranked.slice(0, nodeLimit).sort((a, b) => compareCodeUnits(a.key, b.key));
	const keptKeys = new Set(kept.map((node) => node.key));

	const weights = new Map<string, AggregateEdge>();
	for (const edge of edges) {
		const source = aggregateBucketKey(communityByPath.get(edge.source) ?? null);
		const target =
			edge.target === null
				? null
				: aggregateBucketKey(communityByPath.get(edge.target) ?? null);
		// A dangling endpoint has no bucket, and an intra-bucket edge draws nothing.
		if (target === null || source === target) continue;
		if (!keptKeys.has(source) || !keptKeys.has(target)) continue;

		const first = compareCodeUnits(source, target) <= 0 ? source : target;
		const second = first === source ? target : source;
		const key = `${first}\u0000${second}`;
		const existing = weights.get(key);
		weights.set(
			key,
			existing
				? { source: first, target: second, weight: existing.weight + 1 }
				: { source: first, target: second, weight: 1 },
		);
	}

	// Keep the heaviest pairs when over the cap, then emit them canonically.
	const ordered = [...weights.values()].sort(
		(a, b) =>
			b.weight - a.weight ||
			compareCodeUnits(a.source, b.source) ||
			compareCodeUnits(a.target, b.target),
	);
	const keptEdges = ordered
		.slice(0, edgeLimit)
		.sort(
			(a, b) => compareCodeUnits(a.source, b.source) || compareCodeUnits(a.target, b.target),
		);

	return { nodes: Object.freeze(kept), edges: Object.freeze(keptEdges) };
}
