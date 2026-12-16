/**
 * Ghost (unresolved-target) node descriptors and their placement.
 *
 * RED stub: the exports exist with their final signatures so the suite fails on
 * its assertions (not on a load error); dedupe, ordering, capping and placement
 * land in the GREEN commit.
 */
import type { GraphView } from '../../core/detection/graphView';

/** One ghost: an unresolved linktext, its classification and every note linking it. */
export interface GhostNode {
	readonly linktext: string;
	readonly kind: 'doc' | 'file';
	readonly sources: readonly string[];
}

/** Collects ghost descriptors; the stub collects nothing yet. */
export function collectGhosts(
	_view: GraphView,
	_cap?: number,
): readonly GhostNode[] {
	return [];
}

/** Places ghosts at their sources' centroid; the stub places nothing yet. */
export function placeGhosts(
	_ghosts: readonly GhostNode[],
	_positions: (path: string) => readonly [number, number, number] | undefined,
): ReadonlyMap<string, readonly [number, number, number]> {
	return new Map();
}
