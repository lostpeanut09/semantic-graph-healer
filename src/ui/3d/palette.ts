/**
 * Community palette ranker and the swappable edge-color vocabulary.
 *
 * RED stub: the exports exist with their final signatures so the suite fails on
 * its assertions (not on a load error); the ranking and color mixing land in the
 * GREEN commit.
 */
import type { EdgeKind } from '../../model/graph';
import type { PaletteConstants, Rgb } from './constants';

export type { Rgb };

/** Ranks communities by member count; the stub ranks nothing yet. */
export function rankCommunities(
	_communityByPath: ReadonlyMap<string, number | null>,
): ReadonlyMap<number, number> {
	return new Map();
}

/** One color per community rank; the stub always returns black. */
export function communityColor(
	_community: number | null,
	_ranks: ReadonlyMap<number, number>,
	_palette?: PaletteConstants,
): Rgb {
	return { r: 0, g: 0, b: 0 };
}

/** Edge color vocabulary; the stub always returns black. */
export type EdgeColorFn = (kind: EdgeKind, confidence: number) => Rgb;

export const defaultEdgeColor: EdgeColorFn = (_kind, _confidence) => ({ r: 0, g: 0, b: 0 });

/** Ghost node color; the stub always returns black. */
export function ghostColor(_palette?: PaletteConstants): Rgb {
	return { r: 0, g: 0, b: 0 };
}
