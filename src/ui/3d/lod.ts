/**
 * Data-level level of detail for the 3D view: tier selection with hysteresis,
 * the drop order, stable edge sampling and community aggregation.
 *
 * RED stub: the exports exist with their final signatures so the suite fails on
 * its assertions (never on a load error); the logic lands in the GREEN commit.
 */
import { THREE_D_CONSTANTS, type LodConstants } from './constants';

/** The three detail tiers, from richest to most aggregated. */
export type LodTier = 'full' | 'reduced' | 'aggregated';

/** The counts a tier decision reads; both are clamped before use. */
export interface LodCounts {
	readonly nodeCount: number;
	readonly edgeCount: number;
}

/** Picks the detail tier; the stub always claims full detail. */
export function selectTier(
	_counts: LodCounts,
	_previous: LodTier | null,
	_constants: LodConstants = THREE_D_CONSTANTS.lod,
): LodTier {
	return 'full';
}
