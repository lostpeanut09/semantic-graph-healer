/**
 * DET-08 Taxonomic skip: a hierarchy edge (`up`/`down`/`parent`/`child`) whose
 * endpoints sit more than one folder level apart.
 *
 * `next`/`prev` are siblings, not a hierarchy, so they never produce a skip.
 * Folder depth is the single level model: `levelOf` is the only place that
 * arithmetic lives, and a missing facts entry suppresses an edge instead of
 * guessing a level for it.
 */
import type { NoteFacts } from '../../../model/noteFacts';
import type { DetectionContext, Detector, Finding } from '../types';

/** Folder depth as the one taxonomic level model: root is 0, one segment is 1. */
export function levelOf(facts: NoteFacts): number {
	void facts;
	return 0;
}

/** The taxonomic-skip detector: RED stub - returns no findings yet. */
export const taxonomicSkips: Detector = {
	id: 'taxonomic-skip',
	detect(context: DetectionContext): Finding[] {
		void context;
		return [];
	},
};
