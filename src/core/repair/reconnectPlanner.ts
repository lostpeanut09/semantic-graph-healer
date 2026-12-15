/**
 * reconnect-orphan planner (REP-11): an unresolved orphan is reconnected to
 * its highest-ranked context note by ONE managed append-link step written on
 * the orphan itself (mirroring add-reciprocal), scored by the one Phase 06
 * HTR helper. The choice is gated on CHOICE quality - the top-1 score and its
 * margin over the runner-up, reusing the conflict gate's numbers - never on
 * the detector's orphan confidence (a flat 1.0). Below the gate the planner
 * returns a typed skip with the numbers spelled out; it never forces a link
 * (T-08-10). Pure function of injected inputs: no vault reads happen here.
 */
import * as z from 'zod/mini';
import { err, type Result } from '../../model/errors';
import { clamp01 } from '../detection/constants';
import type { NoteFacts } from '../../model/noteFacts';
import type { Suggestion } from '../detection/types';
import { buildRankingLookup, rankCandidates } from '../analysis/ranking';
import { DEFAULT_REPAIR_CONSTANTS, type RepairConstants } from './constants';
import {
	nextRepairId,
	repairPlanSchema,
	type RepairError,
	type RepairPlan,
} from './repairPlan';

/** Everything the reconnect planner needs; all injected, absent any one is a typed rejection. */
export interface ReconnectPlannerDeps {
	/** Note facts per vault path: tag sets and folders for every candidate. */
	readonly notes?: ReadonlyMap<string, NoteFacts>;
	/** Community id per vault path (same-community membership lifts similarity). */
	readonly communities?: ReadonlyMap<string, number>;
	/** Degree centrality per vault path, feeding the HTR centrality component. */
	readonly centrality?: ReadonlyMap<string, number>;
	/** Gate numbers; defaults reuse the conflict gate (autoSuggestMin / minMargin). */
	readonly constants?: RepairConstants;
	/** Link text for the winner path; injected by the registry wrapper. */
	readonly linktextForPath?: (path: string) => string;
	/** Ids forwarded from planForSuggestion; production callers omit them. */
	readonly ids?: { readonly id?: string; readonly batchId?: string };
}

/** The only payload the reconnect planner trusts: the orphan detector's `{note}` shape. */
const reconnectOrphanPayloadSchema = z.object({ note: z.string() });

/**
 * Same-community similarity lift: a candidate in the orphan's community is
 * contextually related even with thin tag overlap, so its tag-Jaccard is
 * lifted by this bonus (clamped to 1). Neighbor-Jaccard is degenerate for a
 * true orphan (zero neighbors by definition), so tags + community are the
 * similarity inputs RESEARCH Q5 verified.
 */
const COMMUNITY_SIMILARITY_BONUS = 0.25;

/** Two decimals, so explanations are stable and locale-free. */
function formatScore(value: number): string {
	return value.toFixed(2);
}

/** Link text for a vault path when no helper is injected: `notes/B.md` -> `notes/B`. */
function defaultLinktextForPath(path: string): string {
	const normalized = path.replace(/^\.\//, '');
	return normalized.endsWith('.md') ? normalized.slice(0, -'.md'.length) : normalized;
}

/**
 * Plans the reconnection, or returns the typed below-gate skip. Candidates
 * are every injected note except the orphan; similarity is tag-Jaccard over
 * NoteFacts.tags lifted by the same-community bonus, scored through the same
 * `rankCandidates` + `buildRankingLookup` shape the MOC pass uses.
 */
export function planReconnectOrphan(
	suggestion: Suggestion,
	deps: ReconnectPlannerDeps = {},
): Result<RepairPlan, RepairError> {
	const refuse = (message: string): Result<RepairPlan, RepairError> =>
		err({ kind: 'unknown_suggestion', suggestionKind: suggestion.kind, message });
	const payload = reconnectOrphanPayloadSchema.safeParse(suggestion.payload);
	if (!payload.success) {
		return refuse('the reconnect-orphan payload does not carry a string note path');
	}
	const orphan = payload.data.note;
	if (orphan.trim().length === 0) {
		return refuse('the reconnect-orphan payload note path is empty');
	}
	const { notes, communities, centrality } = deps;
	if (notes === undefined || communities === undefined || centrality === undefined) {
		return refuse(
			'the reconnect-orphan planner needs notes, communities and centrality dependencies (planner snapshot)',
		);
	}
	const orphanFacts = notes.get(orphan);
	if (orphanFacts === undefined) {
		return refuse(`no note facts are available for orphan ${orphan}; cannot rank candidates`);
	}

	const orphanTags = new Set(orphanFacts.tags);
	const orphanCommunity = communities.get(orphan);
	const tagOverlap = (path: string): number => {
		const tags = notes.get(path)?.tags ?? [];
		return tags.filter((tag) => orphanTags.has(tag)).length;
	};
	const similarityOf = (path: string): number => {
		const tags = new Set(notes.get(path)?.tags ?? []);
		const union = new Set([...orphanTags, ...tags]);
		const jaccard = union.size === 0 ? 0 : tagOverlap(path) / union.size;
		const sameCommunity =
			orphanCommunity !== undefined && communities.get(path) === orphanCommunity;
		return clamp01(jaccard + (sameCommunity ? COMMUNITY_SIMILARITY_BONUS : 0));
	};

	const lookup = buildRankingLookup(notes, centrality);
	const ranked = rankCandidates(
		[...notes.keys()]
			.filter((path) => path !== orphan)
			.map((path) => ({ path, similarity: similarityOf(path) })),
		lookup,
	);
	const top = ranked[0];
	if (top === undefined) {
		return refuse(`reconnect-orphan skipped: no candidate notes besides ${orphan} exist`);
	}
	const runner = ranked[1];
	const margin = runner === undefined ? null : top.score - runner.score;
	const constants = deps.constants ?? DEFAULT_REPAIR_CONSTANTS;
	const { autoSuggestMin: threshold, minMargin } = constants.conflict;
	const communityMatch =
		orphanCommunity !== undefined && communities.get(top.path) === orphanCommunity;
	const factors =
		`tag overlap ${tagOverlap(top.path)}, community match ${communityMatch ? 'yes' : 'no'}` +
		(communityMatch ? ` (${String(orphanCommunity)})` : '') +
		`, folder score ${formatScore(lookup.folderDepthScore(top.path))}` +
		`, centrality score ${formatScore(lookup.centralityScore(top.path))}`;

	if (top.score < threshold) {
		return refuse(
			`reconnect-orphan skipped: top candidate ${top.path} score ${formatScore(top.score)} is below threshold ${formatScore(threshold)} (${factors}); no link was forced`,
		);
	}
	if (margin !== null && margin < minMargin) {
		return refuse(
			`reconnect-orphan skipped: top candidate ${top.path} score ${formatScore(top.score)} leads runner-up ${runner?.path ?? ''} by margin ${formatScore(margin)}, below minimum margin ${formatScore(minMargin)} (${factors}); no link was forced`,
		);
	}

	const linktextForPath = deps.linktextForPath ?? defaultLinktextForPath;
	return {
		ok: true,
		value: repairPlanSchema.parse({
			id: deps.ids?.id ?? nextRepairId('plan'),
			batchId: deps.ids?.batchId ?? nextRepairId('batch'),
			reason: {
				suggestionKind: suggestion.kind,
				explanations: [
					`top candidate ${top.path}: score ${formatScore(top.score)} (threshold ${formatScore(threshold)}, margin ${margin === null ? 'no runner-up' : formatScore(margin)}); ${factors}`,
				],
			},
			steps: [
				{
					kind: 'append-link',
					file: orphan,
					linktext: linktextForPath(top.path),
				},
			],
		}),
	};
}

