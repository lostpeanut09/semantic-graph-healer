/**
 * DET-11 Bridge note: an articulation point of the undirected note projection,
 * ranked by the largest component its removal separates.
 *
 * RED stub: every connected note is reported as a bridge at the base
 * confidence, so the specification tests fail on their planned assertions.
 * GREEN replaces this body with the prepared articulation index.
 */
import { findingId } from '../id';
import type { DetectionContext, Detector, Finding } from '../types';

/** The bridge detector (stub). */
export const bridgeNotes: Detector = {
	id: 'bridge-note',
	detect(context: DetectionContext): Finding[] {
		return context.graph.sortedNotes
			.filter((path) => context.graph.outDegree(path) + context.graph.inDegree(path) > 0)
			.map(
				(path): Finding => ({
					id: findingId('bridge-note', '', [path]),
					kind: 'bridge-note',
					confidence: context.constants.confidences['bridge-note'],
					notes: [path],
					explanation: `Removing this note separates up to 0 notes from the rest of the vault.`,
					suggestion: { kind: 'strengthen-bridge', payload: { note: path, components: [] } },
				}),
			);
	},
};
