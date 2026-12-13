/**
 * DET-02 Broken link - RED stub.
 *
 * A broken link is an unresolved internal edge, grouped per (source, linktext)
 * with its occurrence count; external URLs are not broken internal links
 * (05-RESEARCH DET-02, Pitfall 6).
 */
import type { DetectionContext, Detector, Finding } from '../types';

/** The broken-link detector: one finding per (source, linktext) pair. */
export const brokenLinks: Detector = {
	id: 'broken-link',
	detect(_context: DetectionContext): Finding[] {
		// RED stub: deliberately returns nothing so the specification fails on its assertions.
		return [];
	},
};
