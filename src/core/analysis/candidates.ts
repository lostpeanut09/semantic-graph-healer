/**
 * The one bounded distance-2 candidate pass shared by the Jaccard record and
 * link prediction: neighbours of neighbours, hub-guarded, merged, sorted and
 * capped deterministically (T-06-13).
 */
import { DEFAULT_ANALYSIS_CONSTANTS, type AnalysisConstants } from './constants';
import type { UndirectedProjection } from './projection';

/** One second-order candidate and how many of the note's neighbours reach it. */
export interface ExpandedCandidate {
	readonly path: string;
	readonly commonCount: number;
}

/** Expands a note's neighbours into bounded, deterministically ordered candidates. */
export function expandCandidates(
	neighbours: readonly string[],
	projection: UndirectedProjection,
	constants: AnalysisConstants = DEFAULT_ANALYSIS_CONSTANTS,
): ExpandedCandidate[] {
	void neighbours;
	void projection;
	void constants;
	return [];
}
