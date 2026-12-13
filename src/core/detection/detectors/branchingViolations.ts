/**
 * DET-09 Branching violation: a note with more than one resolved unique note
 * target under the same `next` or `prev` key, unless that key's branching is
 * allowed by the injected options.
 *
 * Targets are deduped per key and filtered through the note-only view, so
 * duplicates, attachments, unresolved links and self-links never inflate the
 * branch count. The allow options suppress one key each, never globally.
 */
import { compareCodeUnits, findingId } from '../id';
import type { DetectionContext, Detector, Finding } from '../types';

/** The sibling keys with branching semantics, in output order. */
const SIBLING_KEYS = ['next', 'prev'] as const;

type SiblingKey = (typeof SIBLING_KEYS)[number];

/** One pending finding plus the tuple keys it must be sorted by. */
interface BranchFinding {
	readonly source: string;
	readonly key: SiblingKey;
	readonly finding: Finding;
}

/** Whether the options allow branching under one sibling key. */
function isAllowed(context: DetectionContext, key: SiblingKey): boolean {
	return key === 'next' ? context.options.allowNextBranching : context.options.allowPrevBranching;
}

/** The branching detector: one choose-branch finding per over-full sibling key. */
export const branchingViolations: Detector = {
	id: 'branching-violation',
	detect(context: DetectionContext): Finding[] {
		const { graph, constants } = context;
		const pending: BranchFinding[] = [];
		for (const source of graph.sortedNotes) {
			const targetsByKey = new Map<SiblingKey, Set<string>>();
			for (const edge of graph.edgesFrom(source)) {
				const target = edge.target;
				const key = edge.provenanceKey;
				if (target === null || target === source || !graph.isNote(target)) continue;
				if (key !== 'next' && key !== 'prev') continue;
				let targets = targetsByKey.get(key);
				if (!targets) {
					targets = new Set();
					targetsByKey.set(key, targets);
				}
				targets.add(target);
			}
			for (const key of SIBLING_KEYS) {
				const targets = targetsByKey.get(key);
				if (!targets || targets.size <= 1) continue;
				if (isAllowed(context, key)) continue;
				const sortedTargets = [...targets].sort(compareCodeUnits);
				pending.push({
					source,
					key,
					finding: {
						id: findingId('branching-violation', key, [source, ...sortedTargets]),
						kind: 'branching-violation',
						confidence: constants.confidences['branching-violation'],
						notes: [source, ...sortedTargets],
						explanation: `Note ${source} has ${sortedTargets.length} targets under the ${key} key.`,
						suggestion: {
							kind: 'choose-branch',
							payload: { note: source, key, targets: sortedTargets },
						},
					},
				});
			}
		}
		pending.sort(
			(a, b) => compareCodeUnits(a.source, b.source) || compareCodeUnits(a.key, b.key),
		);
		return pending.map((entry) => entry.finding);
	},
};
