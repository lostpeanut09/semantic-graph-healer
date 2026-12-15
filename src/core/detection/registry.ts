/**
 * Fixed-order detector registry: the one place a detector is registered, and
 * the per-detector failure isolation boundary (05-RESEARCH Pattern 8).
 */
import { withErrorBoundary, type GraphError } from '../../model/errors';
import { blackHoles } from './detectors/blackHoles';
import { branchingViolations } from './detectors/branchingViolations';
import { bridgeNotes } from './detectors/bridgeNotes';
import { brokenLinks } from './detectors/brokenLinks';
import { cycles } from './detectors/cycles';
import { isolatedClusters } from './detectors/isolatedClusters';
import { missingReciprocals } from './detectors/missingReciprocals';
import { mocSaturation } from './detectors/mocSaturation';
import { orphans } from './detectors/orphans';
import { semanticIncongruences } from './detectors/semanticIncongruences';
import { structuralDeviation } from './detectors/structuralDeviation';
import { structuralGaps } from './detectors/structuralGaps';
import { tagPropagation } from './detectors/tagPropagation';
import { taxonomicSkips } from './detectors/taxonomicSkips';
import { buildReport } from './report';
import type { DetectionContext, DetectionReport, Detector, DetectorError, Finding } from './types';

/** Findings plus the per-detector failures a report surfaces instead of hiding. */
export interface DetectorRunResult {
	readonly findings: readonly Finding[];
	readonly detectorErrors: readonly DetectorError[];
}

/**
 * The fixed registration order: every registry detector, exactly once. The
 * fifteenth DetectorId, canvas-black-hole, is emitted by the canvas adapter,
 * never here. Detectors are pure and stateless, so the order only fixes the
 * concatenation sequence; the report re-sorts canonically anyway.
 */
export const DETECTOR_REGISTRY: readonly Detector[] = [
	orphans,
	brokenLinks,
	structuralGaps,
	missingReciprocals,
	cycles,
	blackHoles,
	mocSaturation,
	taxonomicSkips,
	branchingViolations,
	semanticIncongruences,
	bridgeNotes,
	isolatedClusters,
	structuralDeviation,
	tagPropagation,
];

/** A human-readable message for any boundary error without leaking an exception shape. */
function messageOf(error: GraphError): string {
	switch (error.kind) {
		case 'vault':
			return error.message;
		case 'not_found':
			return `missing note: ${error.path}`;
		case 'parse':
			return `parse error in ${error.path}: ${error.issues.join(', ')}`;
	}
}

/**
 * Runs every detector in registry order, isolating throws: a failing detector
 * becomes a detectorErrors row and the other findings survive.
 */
export function runDetectors(
	context: DetectionContext,
	registry: readonly Detector[] = DETECTOR_REGISTRY,
): DetectorRunResult {
	const findings: Finding[] = [];
	const detectorErrors: DetectorError[] = [];
	for (const detector of registry) {
		const result = withErrorBoundary(() => detector.detect(context));
		if (!result.ok) {
			detectorErrors.push({ detector: detector.id, message: messageOf(result.error) });
			continue;
		}
		findings.push(...result.value);
	}
	return { findings, detectorErrors };
}

/** Runs the registry and assembles the canonical report from the same context. */
export function runDetection(
	context: DetectionContext,
	registry: readonly Detector[] = DETECTOR_REGISTRY,
): DetectionReport {
	const result = runDetectors(context, registry);
	return buildReport({ ...result, context });
}
