/**
 * The one bounded distance-2 candidate pass shared by the Jaccard record and
 * link prediction: neighbours of neighbours, hub-guarded, merged, sorted and
 * capped deterministically (T-06-13).
 */
import { compareCodeUnits } from '../detection/id';
import { DEFAULT_ANALYSIS_CONSTANTS, type AnalysisConstants } from './constants';
import type { UndirectedProjection } from './projection';

/** One second-order candidate and how many of the note's neighbours reach it. */
export interface ExpandedCandidate {
	readonly path: string;
	readonly commonCount: number;
}

/**
 * Expands a note's neighbours into bounded, deterministically ordered
 * candidates: every neighbour at or below the hub guard contributes its own
 * neighbours, the note itself and its existing neighbours are skipped, counts
 * are merged per path and the result is ordered by (common-neighbour count
 * desc, path asc) and capped at `predictionMaxScored`.
 */
export function expandCandidates(
	note: string,
	neighbours: readonly string[],
	projection: UndirectedProjection,
	constants: AnalysisConstants = DEFAULT_ANALYSIS_CONSTANTS,
): ExpandedCandidate[] {
	const adjacent = new Set(neighbours);
	const counts = new Map<string, number>();
	for (const neighbour of neighbours) {
		if ((projection.degree.get(neighbour) ?? 0) > constants.predictionHubGuard) continue;
		for (const second of projection.adjacency.get(neighbour) ?? []) {
			if (second === note || adjacent.has(second)) continue;
			counts.set(second, (counts.get(second) ?? 0) + 1);
		}
	}
	return [...counts]
		.map(([path, commonCount]) => ({ path, commonCount }))
		.sort((a, b) => b.commonCount - a.commonCount || compareCodeUnits(a.path, b.path))
		.slice(0, constants.predictionMaxScored);
}
