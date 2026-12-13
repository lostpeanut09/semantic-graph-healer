/**
 * DET-15 Structural deviation: a community of size >= 2 whose notes spread over
 * folders with no dominant one (dominant share < 0.5, Clew's boundary).
 *
 * The partition arrives through the context - this detector never clusters, so
 * Phase 6 can swap Louvain in behind that field (05-RESEARCH Open Question 1).
 * Folder strings are data: counted, never joined into a path that is read or
 * written, and the payload sample is capped so a hostile vault cannot inflate
 * the finding (T-05-16).
 */
import { compareCodeUnits, findingId } from '../id';
import type { DetectionContext, Detector, Finding } from '../types';

/** How many members a repair sample may carry; the finding keeps the full list. */
const SAMPLE_CAP = 10;

/** Dominant-folder share at or above which a community counts as consolidated. */
const DOMINANCE_BOUNDARY = 0.5;

/** The structural-deviation detector: one consolidate-folder suggestion per scattered community. */
export const structuralDeviation: Detector = {
	id: 'structural-deviation',
	detect(context: DetectionContext): Finding[] {
		const groups = new Map<number, string[]>();
		for (const [note, community] of context.communities) {
			const members = groups.get(community);
			if (members === undefined) groups.set(community, [note]);
			else members.push(note);
		}
		const findings: Finding[] = [];
		for (const members of groups.values()) {
			members.sort(compareCodeUnits);
			if (members.length < 2) continue;
			const folderCounts = new Map<string, number>();
			let withFacts = 0;
			for (const member of members) {
				const entry = context.notes.get(member);
				if (entry === undefined) continue;
				withFacts += 1;
				folderCounts.set(entry.folder, (folderCounts.get(entry.folder) ?? 0) + 1);
			}
			// No facts anywhere in the community: there is no folder to judge it by.
			if (withFacts === 0) continue;
			let dominantFolder = '';
			let dominantCount = -1;
			for (const [folder, count] of folderCounts) {
				const smallerName =
					count === dominantCount && compareCodeUnits(folder, dominantFolder) < 0;
				if (count > dominantCount || smallerName) {
					dominantFolder = folder;
					dominantCount = count;
				}
			}
			// Strict boundary: exactly half a community is still not dominated.
			if (dominantCount / members.length >= DOMINANCE_BOUNDARY) continue;
			const missing = members.length - withFacts;
			const base = `Community of ${members.length} notes spans ${folderCounts.size} folders; no folder holds half of it.`;
			findings.push({
				id: findingId('structural-deviation', '', members),
				kind: 'structural-deviation',
				confidence: context.constants.confidences['structural-deviation'],
				notes: members,
				explanation:
					missing > 0
						? `${base} ${missing} members have no facts and count toward size only.`
						: base,
				suggestion: {
					kind: 'consolidate-folder',
					payload: {
						dominantFolder,
						folderCount: folderCounts.size,
						sample: members.slice(0, SAMPLE_CAP),
					},
				},
			});
		}
		findings.sort((a, b) => compareCodeUnits(a.notes[0] ?? '', b.notes[0] ?? ''));
		return findings;
	},
};
