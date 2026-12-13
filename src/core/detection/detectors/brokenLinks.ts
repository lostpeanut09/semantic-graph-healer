/**
 * DET-02 Broken link: an unresolved internal edge, grouped per (source,
 * linktext) with its occurrence count.
 *
 * External URLs are not broken internal links, and unresolved edges never enter
 * adjacency - this detector reads the raw edges on purpose (05-RESEARCH
 * DET-02, Pitfall 6). The linktext is untrusted user input: it is truncated
 * before interpolation and carried as plain data (T-05-04).
 */
import { compareCodeUnits, findingId } from '../id';
import type { DetectionContext, Detector, Finding } from '../types';

/** Longest linktext echoed into an explanation; the full text stays in the payload. */
const MAX_LINKTEXT = 120;

/** Caps untrusted text before it is interpolated anywhere (no regex runs over it). */
function truncate(text: string, max: number): string {
	return text.length <= max ? text : text.slice(0, max);
}

/** One grouped broken link before it becomes a finding, kept for the plan's sort. */
interface BrokenEntry {
	readonly source: string;
	readonly linktext: string;
	readonly finding: Finding;
}

/** The broken-link detector: one finding per (source, linktext) pair. */
export const brokenLinks: Detector = {
	id: 'broken-link',
	detect(context: DetectionContext): Finding[] {
		const { graph, constants } = context;
		const entries: BrokenEntry[] = [];
		for (const source of graph.sortedNotes) {
			const counts = new Map<string, number>();
			for (const edge of graph.edgesFrom(source)) {
				if (edge.target !== null || edge.unresolvedKind === 'external') continue;
				counts.set(edge.linktext, (counts.get(edge.linktext) ?? 0) + 1);
			}
			for (const linktext of [...counts.keys()].sort(compareCodeUnits)) {
				const count = counts.get(linktext) ?? 0;
				entries.push({
					source,
					linktext,
					finding: {
						id: findingId('broken-link', linktext, [source]),
						kind: 'broken-link',
						confidence: constants.confidences['broken-link'],
						notes: [source],
						explanation: `Broken link to "${truncate(linktext, MAX_LINKTEXT)}" (${count} occurrence${
							count === 1 ? '' : 's'
						}).`,
						suggestion: { kind: 'create-note', payload: { source, linktext } },
					},
				});
			}
		}
		entries.sort(
			(a, b) => compareCodeUnits(a.source, b.source) || compareCodeUnits(a.linktext, b.linktext),
		);
		return entries.map((entry) => entry.finding);
	},
};
