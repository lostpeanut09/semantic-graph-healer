/**
 * Fixed-order detector registry: the one place a detector is registered, and
 * the per-detector failure isolation boundary (05-RESEARCH Pattern 8).
 */
import { withErrorBoundary, type GraphError } from '../../model/errors';
import { orphans } from './detectors/orphans';
import { buildReport } from './report';
import type { DetectionContext, DetectionReport, Detector, DetectorError, Finding } from './types';

/** Findings plus the per-detector failures a report surfaces instead of hiding. */
export interface DetectorRunResult {
	readonly findings: readonly Finding[];
	readonly detectorErrors: readonly DetectorError[];
}

/** Fixed registration order; detectors are pure and stateless (05-13 completes the list). */
export const DETECTOR_REGISTRY: readonly Detector[] = [orphans];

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
