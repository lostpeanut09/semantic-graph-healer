/**
 * DET-09 Branching violation: a note with more than one resolved unique note
 * target under the same next/prev key, unless that key's branching is allowed.
 *
 * RED stub: the detector returns no findings yet; the specification in
 * tests/core/detection/branchingViolations.test.ts is committed first.
 */
import type { DetectionContext, Detector, Finding } from '../types';

/** The branching detector: one choose-branch finding per over-full sibling key. */
export const branchingViolations: Detector = {
	id: 'branching-violation',
	detect(_context: DetectionContext): Finding[] {
		return [];
	},
};
