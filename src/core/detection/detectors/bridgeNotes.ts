/**
 * DET-11 Bridge note: an articulation point of the undirected note projection,
 * ranked by the largest component its removal separates and capped so a hub
 * farm cannot flood the report.
 *
 * The traversal already happened in prepare.ts: this detector only reads
 * `derived.articulation` (05-RESEARCH DET-11, assumption A10).
 */
import { clamp01, round3 } from '../constants';
import { compareCodeUnits, findingId } from '../id';
import type { DetectionContext, Detector, Finding } from '../types';

/** The floor every bridge starts from. */
const BASE_CONFIDENCE = 0.5;

/** How much of the confidence the separated share may add. */
const IMPACT_WEIGHT = 0.4;

/** The bridge detector: one finding per kept articulation point, impact-ranked. */
export const bridgeNotes: Detector = {
	id: 'bridge-note',
	detect(context: DetectionContext): Finding[] {
		const { graph, derived, constants } = context;
		const total = Math.max(graph.sortedNotes.length, 1);
		const ranked = [...derived.articulation]
			.sort((a, b) => b[1] - a[1] || compareCodeUnits(a[0], b[0]))
			.slice(0, constants.bridgeCap);
		const findings: Finding[] = [];
		for (const [path, separated] of ranked) {
			findings.push({
				id: findingId('bridge-note', '', [path]),
				kind: 'bridge-note',
				confidence: round3(clamp01(BASE_CONFIDENCE + IMPACT_WEIGHT * (separated / total))),
				notes: [path],
				explanation: `Removing this note separates up to ${separated} notes from the rest of the vault.`,
				suggestion: {
					kind: 'strengthen-bridge',
					payload: { note: path, components: [separated] },
				},
			});
		}
		return findings;
	},
};
