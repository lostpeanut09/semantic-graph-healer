/**
 * DET-03 Structural gap: a resolved direct A→C edge that bypasses the logical
 * middle note B of a two-hop A→B→C path (B ∈ out(A) ∩ in(C), B ≠ A, B ≠ C).
 *
 * The intersection is the complexity story (T-05-06): a pair whose smaller
 * adjacency exceeds the hub guard is skipped, the smaller side is iterated
 * against a Set probe of the other, and at most a fixed number of middles is
 * reported per (A, C) - so total work stays bounded on dense vaults.
 */
import { compareCodeUnits, findingId } from '../id';
import type { DetectionContext, Detector, Finding } from '../types';

/** Confidence of a finding whose middle list was capped: less trustworthy, still real. */
const TRUNCATED_CONFIDENCE = 0.4;

/** One pending finding plus the tuple keys it must be sorted by. */
interface GapFinding {
	readonly source: string;
	readonly target: string;
	readonly middle: string;
	readonly finding: Finding;
}

/**
 * The sorted middles of one (source, target) pair, empty when the pair is a hub
 * pair. The probe Set is built once per target and the smaller adjacency is
 * the one iterated, so the loop never materializes the full cross product.
 */
function middlesForPair(
	source: string,
	target: string,
	outSource: readonly string[],
	outSourceSet: ReadonlySet<string>,
	inTarget: readonly string[],
	hubGuard: number,
): string[] {
	if (Math.min(outSource.length, inTarget.length) > hubGuard) return [];
	const middles: string[] = [];
	if (outSource.length <= inTarget.length) {
		const inTargetSet = new Set(inTarget);
		for (const middle of outSource) {
			if (middle !== source && middle !== target && inTargetSet.has(middle)) middles.push(middle);
		}
	} else {
		for (const middle of inTarget) {
			if (middle !== source && middle !== target && outSourceSet.has(middle)) middles.push(middle);
		}
	}
	middles.sort(compareCodeUnits);
	return middles;
}

/** The structural-gap detector: one triple-relink finding per bypassed middle. */
export const structuralGaps: Detector = {
	id: 'structural-gap',
	detect(context: DetectionContext): Finding[] {
		const { graph, constants } = context;
		const pending: GapFinding[] = [];
		for (const source of graph.sortedNotes) {
			const outSource = graph.out(source);
			if (outSource.length === 0) continue;
			const outSourceSet = new Set(outSource);
			for (const target of outSource) {
				const inTarget = graph.in(target);
				const middles = middlesForPair(
					source,
					target,
					outSource,
					outSourceSet,
					inTarget,
					constants.structuralGapHubGuard,
				);
				if (middles.length === 0) continue;
				const truncated = middles.length > constants.structuralGapMaxMiddles;
				const confidence = truncated
					? TRUNCATED_CONFIDENCE
					: constants.confidences['structural-gap'];
				for (const middle of middles.slice(0, constants.structuralGapMaxMiddles)) {
					pending.push({
						source,
						target,
						middle,
						finding: {
							id: findingId('structural-gap', `gap:${middle}`, [source, target]),
							kind: 'structural-gap',
							confidence,
							notes: [source, target],
							explanation: `Direct link ${source} → ${target} bypasses the intermediate note ${middle}.`,
							suggestion: { kind: 'triple-relink', payload: { source, middle, target } },
						},
					});
				}
			}
		}
		pending.sort(
			(a, b) =>
				compareCodeUnits(a.source, b.source) ||
				compareCodeUnits(a.target, b.target) ||
				compareCodeUnits(a.middle, b.middle),
		);
		return pending.map((entry) => entry.finding);
	},
};
