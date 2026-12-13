/**
 * DET-03 Structural gap: a resolved direct A→C edge that bypasses the logical
 * middle note B of a two-hop A→B→C path.
 */
import type { DetectionContext, Detector, Finding } from '../types';

/** The structural-gap detector. */
export const structuralGaps: Detector = {
	id: 'structural-gap',
	detect(_context: DetectionContext): Finding[] {
		return [];
	},
};
