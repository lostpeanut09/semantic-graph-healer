/**
 * DET-07 MOC saturation - RED stub.
 *
 * A MOC is recognized by name, tag or folder predicate (tunable heuristic,
 * 05-RESEARCH Assumptions Log A8) and is saturated when its unique note
 * children exceed the configured maximum.
 */
import type { NoteFacts } from '../../../model/noteFacts';
import type { DetectionContext, Detector, Finding } from '../types';

/** Whether the facts identify a MOC: name, tag or folder evidence. */
export function isMoc(_facts: NoteFacts): boolean {
	// RED stub: deliberately says no so the predicate specification fails.
	return false;
}

/** The MOC saturation detector: one finding per oversized MOC. */
export const mocSaturation: Detector = {
	id: 'moc-saturation',
	detect(_context: DetectionContext): Finding[] {
		// RED stub: deliberately returns nothing so the specification fails on its assertions.
		return [];
	},
};
