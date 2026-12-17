/**
 * DET-08 Taxonomic skip: a hierarchy edge (`up`/`down`/`parent`/`child`) whose
 * endpoints sit more than one folder level apart.
 *
 * `next`/`prev` are siblings, not a hierarchy, so they never produce a skip.
 * Folder depth is the single level model: `levelOf` is the only place that
 * arithmetic lives, and a missing facts entry suppresses an edge instead of
 * guessing a level for it. Folder strings are data: they are split and counted,
 * never joined into a filesystem path (T-05-15).
 */
import type { NoteFacts } from '../../../model/noteFacts';
import { compareCodeUnits, findingId } from '../id';
import type { DetectionContext, Detector, Finding } from '../types';

/** Folder depth as the one taxonomic level model: root is 0, one segment is 1. */
export function levelOf(facts: NoteFacts): number {
	// Empty segments are ignored so a stray leading/trailing slash never adds a level.
	return facts.folder.split('/').filter(Boolean).length;
}

/** One pending finding plus the tuple keys it must be sorted by. */
interface SkipFinding {
	readonly source: string;
	readonly target: string;
	readonly key: string;
	readonly finding: Finding;
}

/** The taxonomic-skip detector: one add-middle-link finding per level jump. */
export const taxonomicSkips: Detector = {
	id: 'taxonomic-skip',
	detect(context: DetectionContext): Finding[] {
		const { graph, notes, constants } = context;
		const levelKeys = new Set(constants.levelKeys);
		const seen = new Set<string>();
		const pending: SkipFinding[] = [];
		for (const source of graph.sortedNotes) {
			for (const edge of graph.edgesFrom(source)) {
				const target = edge.target;
				const key = edge.provenanceKey;
				if (target === null || target === source || !graph.isNote(target)) continue;
				if (key === undefined || !levelKeys.has(key)) continue;
				// Integration-derived evidence never authors content (mirrors T-12-16).
				if (edge.provenance === 'integration') continue;
				const from = notes.get(source);
				const to = notes.get(target);
				// A missing facts entry is never guessed into a level.
				if (from === undefined || to === undefined) continue;
				const dedupe = `${source}\u0000${target}\u0000${key}`;
				if (seen.has(dedupe)) continue;
				seen.add(dedupe);
				const fromLevel = levelOf(from);
				const delta = levelOf(to) - fromLevel;
				if (Math.abs(delta) <= 1) continue;
				pending.push({
					source,
					target,
					key,
					finding: {
						id: findingId('taxonomic-skip', key, [source, target]),
						kind: 'taxonomic-skip',
						confidence: constants.confidences['taxonomic-skip'],
						notes: [source, target],
						explanation: `Hierarchy ${key} link from ${source} (level ${fromLevel}) to ${target} (level ${fromLevel + delta}) skips ${Math.abs(delta) - 1} folder level(s).`,
						suggestion: {
							kind: 'add-middle-link',
							payload: {
								from: source,
								to: target,
								expectedLevel: fromLevel + Math.sign(delta),
							},
						},
					},
				});
			}
		}
		pending.sort(
			(a, b) =>
				compareCodeUnits(a.source, b.source) ||
				compareCodeUnits(a.target, b.target) ||
				compareCodeUnits(a.key, b.key),
		);
		return pending.map((entry) => entry.finding);
	},
};
