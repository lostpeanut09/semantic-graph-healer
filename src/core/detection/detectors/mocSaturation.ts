/**
 * DET-07 MOC saturation: a MOC candidate whose unique note children exceed
 * the configured maximum.
 *
 * MOC identification is a deliberately small, tunable heuristic: a name
 * containing the word MOC, a tag whose final segment is `moc`, or a folder
 * segment named `moc`/`mocs` (05-RESEARCH DET-07, Assumptions Log A8). A note
 * without facts is never guessed into being a MOC.
 */
import type { NoteFacts } from '../../../model/noteFacts';
import { findingId } from '../id';
import type { DetectionContext, Detector, Finding } from '../types';

/** Whether one tag's final `/`-separated segment is `moc` (case-insensitive). */
function isMocTag(tag: string): boolean {
	const segments = tag.split('/');
	return (segments[segments.length - 1] ?? '').toLowerCase() === 'moc';
}

/** Whether one folder path contains a `moc` or `mocs` segment (case-insensitive). */
function isMocFolder(folder: string): boolean {
	return folder.split('/').some((segment) => {
		const lower = segment.toLowerCase();
		return lower === 'moc' || lower === 'mocs';
	});
}

/**
 * Whether the facts identify a MOC: name, tag or folder evidence. The name
 * pattern is a linear word-boundary match over a short basename (Pitfall 8).
 */
export function isMoc(facts: NoteFacts): boolean {
	return (
		/\bmoc\b/i.test(facts.name) ||
		facts.tags.some(isMocTag) ||
		isMocFolder(facts.folder)
	);
}

/** The MOC saturation detector: one finding per oversized MOC. */
export const mocSaturation: Detector = {
	id: 'moc-saturation',
	detect(context: DetectionContext): Finding[] {
		const { graph, notes, constants, options } = context;
		const findings: Finding[] = [];
		for (const path of graph.sortedNotes) {
			const noteFacts = notes.get(path);
			if (noteFacts === undefined || !isMoc(noteFacts)) continue;
			const childCount = graph.out(path).length;
			if (childCount <= options.mocSaturationMaxChildren) continue;
			findings.push({
				id: findingId('moc-saturation', '', [path]),
				kind: 'moc-saturation',
				confidence: constants.confidences['moc-saturation'],
				notes: [path],
				explanation: `MOC with ${childCount} unique children exceeds the ${options.mocSaturationMaxChildren}-child limit; consider splitting it.`,
				suggestion: { kind: 'split-moc', payload: { moc: path, childCount } },
			});
		}
		return findings;
	},
};
