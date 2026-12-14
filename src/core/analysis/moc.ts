/**
 * MOC suggestions: every community of 5 or more members becomes one
 * create-moc suggestion with HTR-ranked, capped members and a deterministic
 * title.
 *
 * This is analysis data, not a detector finding: the decision of *which*
 * clusters deserve a MOC belongs with the ranking surfaces, while Phase 08
 * (REP-10) owns executing the payload against the vault.
 */
import type { NoteFacts } from '../../model/noteFacts';
import { clamp01, round3 } from '../detection/constants';
import type { GraphView } from '../detection/graphView';
import { compareCodeUnits } from '../detection/id';
import { DEFAULT_ANALYSIS_CONSTANTS, type AnalysisConstants } from './constants';
import { rankCandidates, type RankingLookup } from './ranking';

/** One community worth a MOC: ranked members, the full size and a typed create-moc payload. */
export interface MocSuggestion {
	readonly community: number;
	readonly members: readonly string[];
	readonly totalMembers: number;
	readonly suggestedTitle: string;
	readonly score: number;
	readonly suggestion: {
		kind: 'create-moc';
		payload: { community: number; title: string; members: readonly string[] };
	};
}

/** Everything one MOC pass reads: the graph, its facts, the partition and the ranking seam. */
export interface SuggestMocsInput {
	readonly graph: GraphView;
	readonly notes: ReadonlyMap<string, NoteFacts>;
	readonly communities: ReadonlyMap<string, number>;
	readonly lookup: RankingLookup;
	readonly constants?: AnalysisConstants;
}

/**
 * One member's intra-community link density: the distinct neighbours inside
 * the community (either direction, each counted once) over the members it
 * could link to, clamped to 0..1.
 */
function intraCommunitySimilarity(
	graph: GraphView,
	path: string,
	group: ReadonlySet<string>,
	denominator: number,
): number {
	if (!(denominator > 0)) return 0;
	const linked = new Set<string>();
	for (const target of graph.out(path)) {
		if (target !== path && group.has(target)) linked.add(target);
	}
	for (const origin of graph.in(path)) {
		if (origin !== path && group.has(origin)) linked.add(origin);
	}
	return clamp01(linked.size / denominator);
}

/** Characters no note filename may carry: path separators plus the platform-reserved set. */
const RESERVED_FILENAME = /[\\/:*?"<>|]/g;

/**
 * A vault folder path is not a filename: the MOC title doubles as the note name
 * Phase 08 creates, so path separators and the characters a filename reserves
 * become '-'. Grouping still counts the original folder - only the label is
 * sanitized.
 */
function filenameSafe(folder: string): string {
	// Control characters are mapped by code point, so the regexes stay free of a
	// control-character range.
	const printable = Array.from(folder, (char) =>
		char.codePointAt(0)! < 0x20 ? '-' : char,
	).join('');
	return printable.replace(RESERVED_FILENAME, '-');
}

/**
 * The MOC title: the most common folder among the members, a code-unit
 * tie-break, 'root' for a member with no folder ('' or unknown), and a
 * filename-safe label.
 */
function titleFor(members: readonly string[], notes: ReadonlyMap<string, NoteFacts>): string {
	const counts = new Map<string, number>();
	for (const path of members) {
		const folder = notes.get(path)?.folder ?? '';
		const label = folder.length > 0 ? folder : 'root';
		counts.set(label, (counts.get(label) ?? 0) + 1);
	}
	let best = 'root';
	let bestCount = -1;
	// Sorted iteration plus a strict `>` keeps the code-unit smallest on a tie.
	for (const label of [...counts.keys()].sort(compareCodeUnits)) {
		const count = counts.get(label) ?? 0;
		if (count > bestCount) {
			best = label;
			bestCount = count;
		}
	}
	return `MOC - ${filenameSafe(best)}`;
}

/**
 * Turns the canonical partition into MOC data: one suggestion per community of
 * at least `mocMinMembers`, its members ordered by the one HTR helper with
 * intra-community density as similarity, capped at `mocMemberCap` with the
 * full size kept, then titled and ordered by (score desc, community asc).
 *
 * Nothing here touches the vault: the payload is what Phase 08 executes.
 */
export function suggestMocs(input: SuggestMocsInput): MocSuggestion[] {
	const constants = input.constants ?? DEFAULT_ANALYSIS_CONSTANTS;
	// The partition is the membership authority: iterate its keys in path order,
	// so the grouping (and every later tie-break) never depends on map order.
	const groups = new Map<number, string[]>();
	for (const path of [...input.communities.keys()].sort(compareCodeUnits)) {
		const community = input.communities.get(path);
		if (community === undefined) continue;
		const members = groups.get(community);
		if (members === undefined) groups.set(community, [path]);
		else members.push(path);
	}

	const suggestions: MocSuggestion[] = [];
	for (const [community, members] of groups) {
		if (members.length < constants.mocMinMembers) continue;
		const group = new Set(members);
		const denominator = members.length - 1;
		const ranked = rankCandidates(
			members.map((path) => ({
				path,
				similarity: intraCommunitySimilarity(input.graph, path, group, denominator),
			})),
			input.lookup,
		);
		// Cap after ranking: the kept rows are the best-ordered ones (T-06-21).
		const kept = ranked.slice(0, constants.mocMemberCap);
		if (kept.length === 0) continue;
		const paths = kept.map((row) => row.path);
		const score = round3(kept.reduce((sum, row) => sum + row.score, 0) / kept.length);
		const suggestedTitle = titleFor(paths, input.notes);
		suggestions.push({
			community,
			members: paths,
			totalMembers: members.length,
			suggestedTitle,
			score,
			suggestion: {
				kind: 'create-moc',
				payload: { community, title: suggestedTitle, members: paths },
			},
		});
	}
	return suggestions.sort((a, b) => b.score - a.score || a.community - b.community);
}
