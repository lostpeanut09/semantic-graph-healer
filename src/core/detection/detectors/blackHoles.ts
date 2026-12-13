/**
 * DET-06 Black hole / sink - RED stub.
 *
 * A black hole is a note with zero note-only out-degree and at least the
 * configured in-degree threshold; degrees come from note-only adjacency, so
 * attachments, self-links, duplicates and unresolved edges never count
 * (05-RESEARCH DET-06, Pitfalls 4, 5, 6 and 15).
 */
import type { DetectionContext, Detector, Finding } from '../types';

/** The sink detector: one finding per note that only receives links. */
export const blackHoles: Detector = {
	id: 'black-hole',
	detect(_context: DetectionContext): Finding[] {
		// RED stub: deliberately returns nothing so the specification fails on its assertions.
		return [];
	},
};
