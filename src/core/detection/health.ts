/**
 * Health axes (DET-16): four clamped 0..1 scores plus the density band id.
 *
 * Formulas follow 05-RESEARCH DET-16 in the documented order, then clamp and
 * round at the record boundary so band assertions never see float drift.
 */
import {
	clamp01,
	DEFAULT_CONSTANTS,
	round3,
	type DensityBand,
	type DetectionConstants,
} from './constants';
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

const DAY_MS = 86_400_000;

/** Directed density before rounding: band selection compares the exact value. */
export function densityRatioOf(notes: number, logicalEdges: number): number {
	if (notes <= 1) return 0;
	return logicalEdges / (notes * (notes - 1));
}

/** Directed density: logical edges over the V·(V−1) possible ordered pairs, rounded to 3 decimals. */
export function densityOf(notes: number, logicalEdges: number): number {
	return round3(densityRatioOf(notes, logicalEdges));
}

/** The first band whose upper bound exceeds the density; the last band above every threshold. */
export function densityBandFor(
	density: number,
	bands: readonly DensityBand[] = DEFAULT_CONSTANTS.densityBands,
): DensityBand {
	for (const band of bands) {
		if (density < band.max) return band;
	}
	return bands[bands.length - 1]!;
}

/** Computes the four axes and the density band from pre-counted inputs. */
export function computeHealth(
	input: HealthInput,
	constants: DetectionConstants = DEFAULT_CONSTANTS,
): HealthReport {
	const notes = Math.max(input.notes, 1);
	const connectivity = round3(clamp01(1 - (2 * input.orphans) / notes));
	const linkIntegrity = round3(
		clamp01(1 - (5 * input.brokenLinks) / Math.max(input.logicalEdges + input.brokenLinks, 1)),
	);
	const structure = round3(
		clamp01(
			0.6 * (input.taggedNotes / notes) +
				0.4 * (1 - Math.min(1, input.hubIncidentEdges / Math.max(2 * input.logicalEdges, 1))),
		),
	);
	const stamp = Math.max(
		input.lastMetadataEventAt ?? Number.NEGATIVE_INFINITY,
		input.analyzedAt ?? Number.NEGATIVE_INFINITY,
	);
	const ageDays = Number.isFinite(stamp) ? (input.now - stamp) / DAY_MS : 0;
	const freshness = round3(clamp01(1 - ageDays / constants.freshnessHorizonDays));
	// The band comes from the exact ratio: rounding first can push a value over a
	// band boundary it never crossed (IN-04).
	return {
		connectivity,
		linkIntegrity,
		structure,
		freshness,
		densityBand: densityBandFor(
			densityRatioOf(input.notes, input.logicalEdges),
			constants.densityBands,
		).id,
	};
}
