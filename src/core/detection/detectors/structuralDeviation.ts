/**
 * RED stub for the structural-deviation detector (05-11 Task 2): the real
 * dominant-folder boundary replaces this body in the GREEN commit.
 */
import type { DetectionContext, Detector, Finding } from '../types';

/** RED stub: reports nothing. */
export const structuralDeviation: Detector = {
	id: 'structural-deviation',
	detect(_context: DetectionContext): Finding[] {
		return [];
	},
};
