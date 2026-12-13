/**
 * DET-14 Isolated cluster: every connected component of the undirected note
 * projection except the largest ("the vault's main body"), keeping size >= 2
 * (size-1 is the orphan detector's job).
 *
 * Components come prepared, largest first, so index 0 is the main body and the
 * rest are already in report order (05-RESEARCH DET-14). The finding keeps the
 * full member list for repair while every payload sample stays capped.
 */
import { findingId } from '../id';
import type { DetectionContext, Detector, Finding } from '../types';

/** How many members a repair sample may carry; the finding keeps the full list. */
const SAMPLE_CAP = 10;

/** The isolated-cluster detector: one finding per non-main-body component of size >= 2. */
export const isolatedClusters: Detector = {
	id: 'isolated-cluster',
	detect(context: DetectionContext): Finding[] {
		const components = context.derived.components;
		if (components.length < 2) return [];
		const mainBody = components[0]!;
		const findings: Finding[] = [];
		for (const members of components.slice(1)) {
			if (members.length < 2) continue;
			findings.push({
				id: findingId('isolated-cluster', '', members),
				kind: 'isolated-cluster',
				confidence: context.constants.confidences['isolated-cluster'],
				notes: members,
				explanation: `${members.length} notes form a cluster disconnected from the main body of ${mainBody.length} notes.`,
				suggestion: {
					kind: 'merge-cluster',
					payload: {
						size: members.length,
						clusterSample: members.slice(0, SAMPLE_CAP),
						mainBodySample: mainBody.slice(0, SAMPLE_CAP),
					},
				},
			});
		}
		return findings;
	},
};
