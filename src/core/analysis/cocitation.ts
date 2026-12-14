/**
 * Co-citation: notes sharing inbound sources. Pair accumulation over each
 * source's sorted targets, guarded against hubs, capped per note and ordered
 * through the HTR helper (ANL-04).
 *
 * Pair accumulation costs `sum d(S)^2` over sources, bounded by the hub guard,
 * instead of the unbounded `sum deg(p)` a per-note recomputation would walk on
 * a hub. Each unordered pair is scored once per shared source and stored in
 * both directions, so every note's row lists its own partners (T-06-10). The
 * accumulator itself is bounded per note (see `increment`): the hub guard
 * bounds one source, not the sum over sources.
 */
import { round3 } from '../detection/constants';
import { compareCodeUnits } from '../detection/id';
import type { GraphView } from '../detection/graphView';
import { DEFAULT_ANALYSIS_CONSTANTS, type AnalysisConstants } from './constants';
import { rankCandidates, type Candidate, type RankingLookup } from './ranking';

/** One co-cited partner: its path and the number of sources shared with the note. */
export interface CocitationPartner {
	readonly path: string;
	readonly score: number;
}

/** One note's co-citation row: ranked partners and the largest partner score it kept. */
export interface CocitationRecord {
	readonly path: string;
	readonly partners: readonly CocitationPartner[];
	readonly maxScore: number;
}

/**
 * Accumulates shared-source pairs in one pass over the sorted notes - sources
 * above the hub guard or with fewer than two targets contribute nothing, and
 * unresolved targets are already absent from the view - then converts the
 * accumulator into records: floor by minScore, normalize by the largest
 * surviving score, rank through `rankCandidates` (so HTR, not the raw count,
 * decides order), cap per note, and drop empty rows. Records come out sorted by
 * path, so insertion order never changes the list.
 */
export function computeCocitation(
	graph: GraphView,
	lookup: RankingLookup,
	constants: AnalysisConstants = DEFAULT_ANALYSIS_CONSTANTS,
): CocitationRecord[] {
	const pairs = new Map<string, Map<string, number>>();
	const cap = constants.cocitationPairCap;
	const increment = (note: string, partner: string): void => {
		let partners = pairs.get(note);
		if (partners === undefined) {
			partners = new Map();
			pairs.set(note, partners);
		}
		partners.set(partner, (partners.get(partner) ?? 0) + 1);
		// The accumulator's size is sum d(S)^2 over sources - the hub guard bounds
		// one source, not the sum - so a note's map is pruned to the best `cap`
		// partners (count desc, path asc: the order the record ranking starts
		// from) whenever it crosses twice that. Memory stays O(n * cap), and a
		// note whose partners fit under the cap is untouched. A pruned partner
		// can return through a later source with a reset count; its score is then
		// understated rather than its row unbounded.
		if (partners.size > cap * 2) {
			const kept = [...partners]
				.sort((a, b) => b[1] - a[1] || compareCodeUnits(a[0], b[0]))
				.slice(0, cap);
			partners.clear();
			for (const [path, score] of kept) partners.set(path, score);
		}
	};
	for (const source of graph.sortedNotes) {
		const targets = graph.out(source);
		const degree = targets.length;
		if (degree < 2 || degree > constants.cocitationHubGuard) continue;
		for (let i = 0; i < degree; i++) {
			for (let j = i + 1; j < degree; j++) {
				// Sorted targets: targets[i] < targets[j] in code units, so the
				// unordered pair is enumerated exactly once per source.
				increment(targets[i]!, targets[j]!);
				increment(targets[j]!, targets[i]!);
			}
		}
	}

	const records: CocitationRecord[] = [];
	for (const [path, byPartner] of pairs) {
		const kept = new Map(
			[...byPartner].filter(([, score]) => score >= constants.cocitationMinScore),
		);
		if (kept.size === 0) continue;
		let maxScore = 0;
		for (const score of kept.values()) maxScore = Math.max(maxScore, score);
		const candidates: Candidate[] = [...kept].map(([partner, score]) => ({
			path: partner,
			similarity: maxScore > 0 ? score / maxScore : 0,
		}));
		const ranked = rankCandidates(candidates, lookup).slice(0, constants.cocitationPairCap);
		const partners = ranked.map((row) => ({
			path: row.path,
			score: round3(kept.get(row.path) ?? 0),
		}));
		let cappedMax = 0;
		for (const partner of partners) cappedMax = Math.max(cappedMax, partner.score);
		records.push({ path, partners, maxScore: cappedMax });
	}
	return records.sort((a, b) => compareCodeUnits(a.path, b.path));
}
