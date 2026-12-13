/**
 * Health axes (DET-16): four clamped 0..1 scores plus the density band id.
 *
 * RED stub: the shapes are final; the formulas land in the GREEN step.
 */
import { DEFAULT_CONSTANTS, type DensityBand } from './constants';
import type { HealthReport } from './types';

/** Everything the health axes need, already counted from canonical findings. */
export interface HealthInput {
	readonly notes: number;
	readonly orphans: number;
	readonly brokenLinks: number;
	readonly logicalEdges: number;
	readonly taggedNotes: number;
	readonly hubIncidentEdges: number;
	readonly now: number;
	readonly lastMetadataEventAt: number | null;
	readonly analyzedAt: number | null;
}

/** Directed density: logical edges over the V·(V−1) possible ordered pairs. */
export function densityOf(notes: number, logicalEdges: number): number {
	void notes;
	void logicalEdges;
	return -1;
}

/** The first band whose upper bound exceeds the density; the last band above all. */
export function densityBandFor(
	density: number,
	bands: readonly DensityBand[] = DEFAULT_CONSTANTS.densityBands,
): DensityBand {
	void density;
	void bands;
	return { id: 'stub', max: -1, interpretation: 'stub' };
}

/** Computes the four axes and the density band. */
export function computeHealth(
	input: HealthInput,
	constants: import('./constants').DetectionConstants = DEFAULT_CONSTANTS,
): HealthReport {
	void input;
	void constants;
	return { connectivity: -1, linkIntegrity: -1, structure: -1, freshness: -1, densityBand: 'stub' };
}
