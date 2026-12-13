/**
 * DET-06 Black hole / sink: a note with zero note-only out-degree and at
 * least the configured in-degree threshold.
 *
 * Degrees come from note-only adjacency, so attachments, self-links,
 * duplicate edges and unresolved links never count (05-RESEARCH DET-06,
 * Pitfalls 4, 5, 6 and 15). The inbound sample is capped so a huge hub cannot
 * inflate the finding (T-05-05).
 */
import { findingId } from '../id';
import type { DetectionContext, Detector, Finding } from '../types';

/** How many sorted in-neighbors the suggestion carries. */
const INBOUND_SAMPLE = 5;

/** The sink detector: one finding per note that only receives links. */
export const blackHoles: Detector = {
	id: 'black-hole',
	detect(context: DetectionContext): Finding[] {
		const { graph, constants, options } = context;
		const findings: Finding[] = [];
		for (const path of graph.sortedNotes) {
			const outbound = graph.out(path);
			if (outbound.length > 0) continue;
			const inbound = graph.in(path);
			if (inbound.length < options.blackHoleMinInDegree) continue;
			findings.push({
				id: findingId('black-hole', '', [path]),
				kind: 'black-hole',
				confidence: constants.confidences['black-hole'],
				notes: [path],
				explanation: `${inbound.length} notes link here; this note links out to none.`,
				suggestion: {
					kind: 'add-outgoing-links',
					payload: { note: path, inboundSample: inbound.slice(0, INBOUND_SAMPLE) },
				},
			});
		}
		return findings;
	},
};
