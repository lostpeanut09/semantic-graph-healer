/**
 * DET-04 Missing reciprocal: a hierarchy-keyed frontmatter edge A→B with no
 * reverse edge B→A of any kind.
 *
 * RED stub: the detector returns no findings yet; the specification in
 * tests/core/detection/missingReciprocals.test.ts is committed first.
 */
import type { DetectionContext, Detector, Finding } from '../types';

/** The reciprocal detector: one finding per one-way hierarchy link. */
export const missingReciprocals: Detector = {
	id: 'missing-reciprocal',
	detect(_context: DetectionContext): Finding[] {
		return [];
	},
};
