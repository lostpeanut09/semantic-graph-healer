/**
 * Ghost (unresolved-target) node descriptors and their placement.
 *
 * A ghost is data, not a three object: one descriptor per distinct unresolved
 * linktext, deduped and capped (T-11-01), placed at the centroid of its source
 * notes - or not placed at all when no source position is finite, so no NaN
 * ever reaches a later buffer.
 */
import type { GraphView } from '../../core/detection/graphView';
import { compareCodeUnits } from '../../core/detection/id';
import { THREE_D_CONSTANTS } from './constants';

/** One ghost: an unresolved linktext, its classification and every note linking it. */
export interface GhostNode {
	readonly linktext: string;
	readonly kind: 'doc' | 'file';
	readonly sources: readonly string[];
}

interface GhostAccumulator {
	readonly kinds: Set<'doc' | 'file'>;
	readonly sources: Set<string>;
}

/**
 * One ghost per distinct unresolved linktext, external URLs excluded, ordered
 * by linktext code units and capped at `cap` (the configured cap by default).
 */
export function collectGhosts(
	view: GraphView,
	cap: number = THREE_D_CONSTANTS.caps.maxGhosts,
): readonly GhostNode[] {
	const byLinktext = new Map<string, GhostAccumulator>();
	for (const source of view.sortedNotes) {
		for (const edge of view.edgesFrom(source)) {
			// A resolved target - a resolved self-link included - is never a ghost.
			if (edge.target !== null) continue;
			// URLs are not notes.
			if (edge.unresolvedKind === 'external') continue;
			// An unresolved link that names its own note is a self-link.
			if (isSelfLink(edge.source, edge.linktext)) continue;
			const kind: 'doc' | 'file' = edge.unresolvedKind === 'file' ? 'file' : 'doc';
			const existing = byLinktext.get(edge.linktext);
			if (existing === undefined) {
				byLinktext.set(edge.linktext, {
					kinds: new Set([kind]),
					sources: new Set([edge.source]),
				});
			} else {
				existing.kinds.add(kind);
				existing.sources.add(edge.source);
			}
		}
	}

	const limit = Number.isFinite(cap) ? Math.max(0, Math.trunc(cap)) : 0;
	const ghosts = [...byLinktext.entries()]
		.map(([linktext, accumulator]) =>
			Object.freeze({
				linktext,
				// One deterministic classification when a linktext is seen both ways.
				kind: [...accumulator.kinds].sort(compareCodeUnits)[0] ?? 'doc',
				sources: Object.freeze([...accumulator.sources].sort(compareCodeUnits)),
			}),
		)
		.sort((a, b) => compareCodeUnits(a.linktext, b.linktext))
		.slice(0, limit);
	return Object.freeze(ghosts);
}

/**
 * Centroid of each ghost's source positions. A ghost with no finite source
 * position is skipped entirely - never the origin, never NaN.
 */
export function placeGhosts(
	ghosts: readonly GhostNode[],
	positions: (path: string) => readonly [number, number, number] | undefined,
): ReadonlyMap<string, readonly [number, number, number]> {
	const placed = new Map<string, readonly [number, number, number]>();
	for (const ghost of ghosts) {
		let x = 0;
		let y = 0;
		let z = 0;
		let count = 0;
		for (const source of ghost.sources) {
			const position = positions(source);
			if (position === undefined) continue;
			const [px, py, pz] = position;
			if (!Number.isFinite(px) || !Number.isFinite(py) || !Number.isFinite(pz)) continue;
			x += px;
			y += py;
			z += pz;
			count += 1;
		}
		if (count === 0) continue;
		placed.set(ghost.linktext, Object.freeze([x / count, y / count, z / count] as const));
	}
	return placed;
}

/**
 * True when an unresolved linktext names its own source note: the note part
 * before any heading or alias matches the source path (or its basename)
 * without the `.md` extension.
 */
function isSelfLink(source: string, linktext: string): boolean {
	const note = linktext.split('#')[0]?.split('|')[0]?.trim() ?? '';
	if (note.length === 0) return false;
	const sourcePath = source.endsWith('.md') ? source.slice(0, -3) : source;
	return note === sourcePath || note === sourcePath.slice(sourcePath.lastIndexOf('/') + 1);
}
