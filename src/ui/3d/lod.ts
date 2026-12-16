/**
 * Data-level level of detail for the 3D view: tier selection with hysteresis,
 * the drop order, stable edge sampling and community aggregation.
 *
 * Pure functions only: every threshold, rank and cap is injected from
 * THREE_D_CONSTANTS, so each tier boundary and sampling order is testable
 * without a GPU.
 */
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

/** Builds the tier plan; the stub always claims full detail. */
export function planLod(
	_counts: LodCounts,
	_previous: LodTier | null,
	_constants: LodConstants = THREE_D_CONSTANTS.lod,
): LodPlan {
	return { tier: 'full', dropLabels: false, aggregate: false, nodeLimit: 0, edgeLimit: 0 };
}

/** Total edge priority; the stub ranks everything equal. */
export function compareEdgePriority(
	_a: TypedEdge,
	_b: TypedEdge,
	_kindRank: Readonly<Record<EdgeKind, number>> = THREE_D_CONSTANTS.edgePriority.kindRank,
): number {
	return 0;
}

/** Highest-priority edges, capped; the stub returns nothing. */
export function sampleEdges(_edges: readonly TypedEdge[], _limit: number): readonly TypedEdge[] {
	return Object.freeze([]);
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

/** Collapses the graph by community; the stub returns nothing. */
export function aggregateByCommunity(
	_nodes: readonly string[],
	_edges: readonly TypedEdge[],
	_communityByPath: ReadonlyMap<string, number | null>,
	_limit: number,
	_constants: LodConstants = THREE_D_CONSTANTS.lod,
): { readonly nodes: readonly AggregateNode[]; readonly edges: readonly AggregateEdge[] } {
	return { nodes: Object.freeze([]), edges: Object.freeze([]) };
}
