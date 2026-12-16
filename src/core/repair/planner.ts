/**
 * The repair planner registry: exactly one {@link Planner} per SuggestionKind,
 * and the only place a detection suggestion becomes a validated RepairPlan.
 *
 * The registry is a Map, not a list scan: an unregistered kind is a typed
 * `unknown_suggestion` rejection - never a throw and never a silently empty
 * plan. A later repair kind is added by appending one entry to
 * {@link REPAIR_PLANNERS}, never by editing the dispatch logic. Steps are
 * canonically ordered by file path with `compareCodeUnits`, the one comparator
 * the core may use (locale-dependent ordering is banned); a planner whose steps
 * are a dependency chain opts out and keeps its own order.
 */
import * as z from 'zod/mini';
import { err, type Result } from '../../model/errors';
import { compareCodeUnits } from '../detection/id';
import type { Suggestion, SuggestionKind } from '../detection/types';
import type { NoteFacts } from '../../model/noteFacts';
import { normalizeTags } from '../../model/noteFacts';
import { candidatesFor, gateDecision, type EdgeProvider } from './conflict';
import type { RepairConstants } from './constants';
import { assertSafeTagText } from './linkEdit';
import {
	nextRepairId,
	repairPlanSchema,
	type RepairError,
	type RepairPlan,
	type RepairStep,
} from './repairPlan';
import { planCreateMoc } from './mocPlanner';
import { planReconnectOrphan } from './reconnectPlanner';
import { planTripleRelink, type TripleRelinkDeps } from './tripleRelink';

/** What a planner may need beyond the suggestion; every field is injected, nothing global. */
export interface PlannerDeps {
	readonly vault?: TripleRelinkDeps['vault'];
	readonly links?: TripleRelinkDeps['links'];
	readonly metadata?: TripleRelinkDeps['metadata'];
	readonly primitives?: TripleRelinkDeps['primitives'];
	readonly removeDirect?: boolean;
	readonly edges?: EdgeProvider;
	readonly constants?: RepairConstants;
	/**
	 * Note facts for plan-time re-validation (propagate-tags reads the parent's
	 * FRONTMATTER tags and each child's merged tags from here; reconnect-orphan
	 * ranks candidates over them). Supplied fresh per plan call by the repair
	 * pipeline's planner-snapshot closure in main.ts; absent this, the metadata
	 * oracle is propagate-tags' fallback source and snapshot planners refuse typed.
	 */
	readonly notes?: ReadonlyMap<string, NoteFacts>;
	/**
	 * Community id per path, for reconnect-orphan same-community similarity.
	 * Supplied with `notes`/`centrality` by the production planner snapshot
	 * (fresh facts, communities/centrality as of the last detection run).
	 */
	readonly communities?: ReadonlyMap<string, number>;
	/** Degree centrality per path, feeding reconnect-orphan's HTR centrality component. */
	readonly centrality?: ReadonlyMap<string, number>;
	/** Tag-propagation coverage threshold; default 0.8 (see DEFAULT_TAG_PROPAGATION). */
	readonly tagThreshold?: number;
	/**
	 * Tag-propagation exclusions: substrings matched against the propagated TAG
	 * VALUE (lowercased), never the parent path or name. Defaults apply when absent.
	 */
	readonly tagExclusions?: readonly string[];
	/** Nested form of the two fields above; flat fields win when both are set. */
	readonly tagPropagation?: {
		readonly threshold?: number;
		readonly exclusions?: readonly string[];
	};
	/**
	 * Existence probe for create-moc unique-ify (see mocPlanner.ts): the
	 * planner checks the authored casing and its case-fold, and the executor's
	 * inside-queue re-check stays the race-proof backstop when this is absent.
	 */
	readonly exists?: (path: string) => boolean;
	/** Existing vault paths folded for create-moc unique-ify (either casing direction). */
	readonly existingPaths?: readonly string[];
	/** Ids forwarded from {@link planForSuggestion}; a planner without its own minting uses them. */
	readonly ids?: PlanIds;
}

/** One planner: turns one suggestion kind into a validated plan or a typed rejection. */
export interface Planner {
	readonly kind: SuggestionKind;
	/**
	 * True when step order is a dependency chain (A before B before C) and must
	 * never be re-sorted by path - the plan's own order is the contract.
	 */
	readonly ordered?: boolean;
	plan(
		suggestion: Suggestion,
		deps?: PlannerDeps,
	): Result<RepairPlan, RepairError> | Promise<Result<RepairPlan, RepairError>>;
}

/** Link text for a vault path: `notes/B.md` -> `notes/B` (the form Obsidian resolves). */
export function linktextForPath(path: string): string {
	const normalized = path.replace(/^\.\//, '');
	return normalized.endsWith('.md') ? normalized.slice(0, -'.md'.length) : normalized;
}

/** Injectable ids for deterministic tests; production callers omit them. */
export interface PlanIds {
	readonly id?: string;
	readonly batchId?: string;
}

/** The only payload the add-reciprocal planner trusts, validated at the detection boundary. */
const addReciprocalPayloadSchema = z.object({ from: z.string(), to: z.string() });

/** add-reciprocal: append one managed reciprocal link line on the source note. */
const addReciprocal: Planner = {
	kind: 'add-reciprocal',
	plan(suggestion) {
		const payload = addReciprocalPayloadSchema.safeParse(suggestion.payload);
		if (!payload.success) {
			return err({
				kind: 'unknown_suggestion',
				suggestionKind: suggestion.kind,
				message: 'the add-reciprocal payload does not carry string from/to paths',
			});
		}
		return {
			ok: true,
			value: repairPlanSchema.parse({
				id: nextRepairId('plan'),
				batchId: nextRepairId('batch'),
				reason: { suggestionKind: suggestion.kind },
				steps: [
					{
						kind: 'append-link',
						file: payload.data.from,
						linktext: linktextForPath(payload.data.to),
					},
				],
			}),
		};
	},
};

/**
 * triple-relink: a three-file chain plan. The steps are a dependency chain, so
 * the plan keeps the planner's A, B, C order and is exempt from path sorting.
 * Its file reads are async, so this planner is the reason the registry contract
 * admits a promise.
 */
const tripleRelink: Planner = {
	kind: 'triple-relink',
	ordered: true,
	async plan(suggestion, deps) {
		if (deps?.vault === undefined || deps.links === undefined || deps.metadata === undefined) {
			return err({
				kind: 'unknown_suggestion',
				suggestionKind: suggestion.kind,
				message: 'the triple-relink planner needs vault, links and metadata dependencies',
			});
		}
		return planTripleRelink(suggestion, {
			vault: deps.vault,
			links: deps.links,
			metadata: deps.metadata,
			...(deps.primitives === undefined ? {} : { primitives: deps.primitives }),
			...(deps.removeDirect === undefined ? {} : { removeDirect: deps.removeDirect }),
			...(deps.ids === undefined ? {} : { ids: deps.ids }),
		});
	},
};

/**
 * resolve-conflict: ranks the candidates and refuses to pick one. The gate may
 * pre-select, but a destructive resolution needs the user's explicit winner, so
 * this registry entry exists to surface the ranked choice - never to auto-plan.
 */
const resolveConflict: Planner = {
	kind: 'resolve-conflict',
	async plan(suggestion, deps) {
		if (
			deps?.vault === undefined ||
			deps.links === undefined ||
			deps.metadata === undefined ||
			deps.edges === undefined
		) {
			return err({
				kind: 'unknown_suggestion',
				suggestionKind: suggestion.kind,
				message: 'the resolve-conflict planner needs vault, links, metadata and edges dependencies',
			});
		}
		const candidates = candidatesFor(suggestion.payload, deps.edges);
		if (!candidates.ok) return candidates;
		const gate = gateDecision(candidates.value, deps.constants);
		// No plan id exists before a winner is chosen; the message carries the gate's why.
		return err({
			kind: 'confirmation_required',
			planId: 'unplanned',
			message: `resolve-conflict needs an explicit winner; ${gate.explanation}`,
		});
	},
};

/**
 * Tag-propagation defaults. The threshold is deliberately 0.8 (pinned), a
 * deliberate change from the old propagator's 0.5: only a tag already carried
 * by at least 80% of a parent's hierarchy children may amplify into the rest.
 * Exclusions are TAG-VALUE substrings matched on the normalized (lowercased)
 * tag itself - a parent tagged [moc, chemistry] still propagates chemistry,
 * and a parent whose NAME contains MOC propagates normally.
 */
export const DEFAULT_TAG_PROPAGATION: {
	readonly threshold: number;
	readonly exclusions: readonly string[];
} = Object.freeze({
	threshold: 0.8,
	exclusions: Object.freeze(['moc', 'index', 'dashboard']),
});

/** The only payload the propagate-tags planner trusts, shared with the detector emitter. */
const propagateTagsPayloadSchema = z.object({
	parent: z.string(),
	tag: z.string(),
	missingChildren: z.array(z.string()),
	totalChildren: z.number(),
});

/** Frontmatter tags of one note from its facts: the `tags` multi-value entry plus a scalar `tags`, #-stripped. */
function frontmatterTagsOfFacts(facts: NoteFacts | undefined): string[] {
	if (facts === undefined) return [];
	const fromMulti =
		facts.frontmatter.multiValueKeys
			.filter((entry) => entry.key.toLowerCase() === 'tags')
			.flatMap((entry) => [...entry.values]) ?? [];
	const scalars = facts.frontmatter.scalars;
	const scalarKey = Object.keys(scalars).find((key) => key.toLowerCase() === 'tags');
	const fromScalar =
		scalarKey === undefined ? [] : (scalars[scalarKey] ?? '').split(/[,\s]+/).filter((v) => v.length > 0);
	return normalizeTags([...fromMulti, ...fromScalar]);
}

/** Frontmatter tags from a raw metadata-cache frontmatter value (`tagsFromFrontmatter` semantics). */
function frontmatterTagsOfRaw(frontmatter: unknown): string[] {
	if (typeof frontmatter !== 'object' || frontmatter === null) return [];
	const tags = (frontmatter as Record<string, unknown>)['tags'];
	if (typeof tags === 'string') return normalizeTags(tags.split(/[,\s]+/).filter((v) => v.length > 0));
	if (Array.isArray(tags)) {
		return normalizeTags(tags.filter((tag): tag is string => typeof tag === 'string'));
	}
	return [];
}

/**
 * propagate-tags: downward-only semantic tag propagation (REP-09). The emitter
 * proposes; this planner RE-VALIDATES at plan time and never trusts it: the tag
 * must be one of the parent's FRONTMATTER tags (a body-only hashtag dies here),
 * there must be at least 2 hierarchy children, every listed missing child must
 * be a real hierarchy child, and the coverage (1 - missing/total, recomputed
 * after dropping children that already carry the tag in their merged facts)
 * must meet the threshold. Exclusions match the tag value by substring.
 * Production settings injection is read at plan time from PlannerDeps
 * ({tagThreshold, tagExclusions}), filled by the repair-pipeline closure in
 * main.ts from the live settings leaf; the safe defaults above apply when
 * the leaf (or the supplier) is absent.
 */
const propagateTags: Planner = {
	kind: 'propagate-tags',
	plan(suggestion, deps) {
		const refuse = (message: string): Result<RepairPlan, RepairError> =>
			err({ kind: 'unknown_suggestion', suggestionKind: suggestion.kind, message });
		const payload = propagateTagsPayloadSchema.safeParse(suggestion.payload);
		if (!payload.success) {
			return refuse('the propagate-tags payload lacks parent/tag/missingChildren/totalChildren');
		}
		const { parent, missingChildren, totalChildren } = payload.data;
		const safeTag = assertSafeTagText(payload.data.tag);
		if (!safeTag.ok) return refuse(`the propagate-tags tag is unsafe: ${safeTag.error.message}`);
		const tag = safeTag.value;

		if (!Number.isInteger(totalChildren) || totalChildren < 2) {
			return refuse(`propagate-tags needs at least 2 children; got ${String(totalChildren)}`);
		}
		if (missingChildren.length > totalChildren) {
			return refuse('the propagate-tags missingChildren exceed totalChildren');
		}

		const rawThreshold =
			deps?.tagThreshold ?? deps?.tagPropagation?.threshold ?? DEFAULT_TAG_PROPAGATION.threshold;
		const threshold =
			typeof rawThreshold === 'number' && Number.isFinite(rawThreshold)
				? Math.min(1, Math.max(0, rawThreshold))
				: DEFAULT_TAG_PROPAGATION.threshold;
		const rawExclusions =
			deps?.tagExclusions ?? deps?.tagPropagation?.exclusions ?? DEFAULT_TAG_PROPAGATION.exclusions;
		const exclusions = rawExclusions
			.filter((entry) => typeof entry === 'string')
			.map((entry) => entry.trim().toLowerCase())
			.filter((entry) => entry.length > 0);
		const loweredTag = tag.toLowerCase();
		const excludedBy = exclusions.find((entry) => loweredTag.includes(entry));
		if (excludedBy !== undefined) {
			return refuse(`tag ${tag} is excluded from propagation (matches exclusion ${excludedBy})`);
		}

		// Plan-time re-validation supply: notes facts first, metadata oracle second.
		const notes = deps?.notes;
		const metadata = deps?.metadata;
		if (notes === undefined && metadata === undefined) {
			return refuse('the propagate-tags planner needs note facts or a metadata oracle');
		}
		const parentFrontmatterTags =
			notes !== undefined
				? frontmatterTagsOfFacts(notes.get(parent))
				: frontmatterTagsOfRaw(metadata?.getFileCache(parent)?.frontmatter);
		if (!parentFrontmatterTags.includes(tag)) {
			return refuse(
				`tag ${tag} is not a frontmatter tag of ${parent}`,
			);
		}

		const mergedTagsOf = (path: string): readonly string[] => {
			if (notes !== undefined) return notes.get(path)?.tags ?? [];
			const cache = metadata?.getFileCache(path);
			if (cache === null || cache === undefined) return [];
			const body = ((cache as { tags?: readonly { tag: string }[] }).tags ?? []).map((t) => t.tag);
			return normalizeTags([...body, ...frontmatterTagsOfRaw(cache.frontmatter)]);
		};
		const hasTag = (path: string): boolean =>
			mergedTagsOf(path).some((value) => {
				const lowered = value.toLowerCase();
				return lowered === loweredTag || lowered.startsWith(`${loweredTag}/`);
			});

		const isHierarchyChild = (child: string): boolean => {
			const edges = deps?.edges;
			if (edges === undefined) return false;
			const upKeys = new Set(['up', 'parent']);
			const downKeys = new Set(['down', 'child']);
			if (
				edges(child).some(
					(edge) =>
						edge.target === parent && edge.provenanceKey !== undefined && upKeys.has(edge.provenanceKey),
				)
			) {
				return true;
			}
			return edges(parent).some(
				(edge) =>
					edge.target === child && edge.provenanceKey !== undefined && downKeys.has(edge.provenanceKey),
			);
		};

		const uniqueMissing = [...new Set(missingChildren)];
		for (const child of uniqueMissing) {
			if (child === parent) return refuse('a parent cannot propagate its tag to itself');
			if (!isHierarchyChild(child)) {
				return refuse(`${child} is not a hierarchy child of ${parent}`);
			}
		}
		const effectiveMissing = uniqueMissing.filter((child) => !hasTag(child));
		// Re-derive the real child set instead of trusting payload counts:
		// down-edges from the parent plus every note that is a hierarchy
		// child. When note facts supply the universe, a payload total or
		// missing set that disagrees with the re-derived sets is refused.
		let gateTotal = totalChildren;
		let gateMissing = effectiveMissing.length;
		if (notes !== undefined) {
			const realChildren = new Set<string>();
			for (const edge of deps?.edges?.(parent) ?? []) {
				if (edge.target !== null && (edge.provenanceKey === 'down' || edge.provenanceKey === 'child')) {
					realChildren.add(edge.target);
				}
			}
			for (const path of notes.keys()) {
				if (path !== parent && isHierarchyChild(path)) realChildren.add(path);
			}
			const realMissing = [...realChildren].filter((child) => !hasTag(child));
			const disagrees =
				realChildren.size < 2 ||
				totalChildren !== realChildren.size ||
				effectiveMissing.length !== realMissing.length ||
				effectiveMissing.some((child) => !realMissing.includes(child));
			if (disagrees) {
				return refuse(
					`the propagate-tags payload disagrees with the re-derived hierarchy of ${parent}`,
				);
			}
			gateTotal = realChildren.size;
			gateMissing = realMissing.length;
		}
		const coverage = 1 - gateMissing / gateTotal;
		if (coverage < threshold) {
			return refuse(
				`coverage ${coverage.toFixed(2)} for tag ${tag} on ${parent} < ${threshold.toFixed(2)} threshold`,
			);
		}
		if (effectiveMissing.length === 0) {
			return refuse(`every hierarchy child of ${parent} already carries tag ${tag}`);
		}
		return {
			ok: true,
			value: repairPlanSchema.parse({
				id: deps?.ids?.id ?? nextRepairId('plan'),
				batchId: deps?.ids?.batchId ?? nextRepairId('batch'),
				reason: {
					suggestionKind: suggestion.kind,
					explanations: [
						`coverage ${coverage.toFixed(2)} >= threshold ${threshold.toFixed(2)} for tag ${tag} from ${parent} (${totalChildren - effectiveMissing.length}/${totalChildren} carry it)`,
					],
				},
				steps: effectiveMissing.map((file) => ({
					kind: 'frontmatter-tag-insert' as const,
					file,
					tag,
				})),
			}),
		};
	},
};

/**
 * create-moc: one cluster payload becomes one create-file step (REP-10). The
 * payload title is consumed verbatim (OQ-1) and unique-ified case-folded
 * against the injected exists probe; see mocPlanner.ts for the contract.
 */
const createMoc: Planner = {
	kind: 'create-moc',
	plan(suggestion, deps) {
		return planCreateMoc(suggestion, {
			linktextForPath,
			...(deps?.exists === undefined ? {} : { exists: deps.exists }),
			...(deps?.existingPaths === undefined ? {} : { existingPaths: deps.existingPaths }),
			...(deps?.ids === undefined ? {} : { ids: deps.ids }),
		});
	},
};

/**
 * reconnect-orphan: orphan -> top-1 context note append-link (REP-11). The
 * planner gates on top-1 choice score/margin (never the detector's 1.0) and
 * refuses typed when the notes/communities/centrality snapshot is absent;
 * see reconnectPlanner.ts for the scoring contract.
 */
const reconnectOrphan: Planner = {
	kind: 'reconnect-orphan',
	plan(suggestion, deps) {
		return planReconnectOrphan(suggestion, {
			linktextForPath,
			...(deps?.notes === undefined ? {} : { notes: deps.notes }),
			...(deps?.communities === undefined ? {} : { communities: deps.communities }),
			...(deps?.centrality === undefined ? {} : { centrality: deps.centrality }),
			...(deps?.constants === undefined ? {} : { constants: deps.constants }),
			...(deps?.ids === undefined ? {} : { ids: deps.ids }),
		});
	},
};

/** The only payload the add-outgoing-links planner trusts: a note plus sampled inbound neighbours. */
const addOutgoingLinksPayloadSchema = z.object({
	note: z.string(),
	inboundSample: z.array(z.string()),
});

/**
 * add-outgoing-links: append one link from the sink/semantic source note to
 * its first sampled neighbour. The payload is re-validated here; a missing
 * or self sample refuses typed instead of planning a self-link.
 */
const addOutgoingLinks: Planner = {
	kind: 'add-outgoing-links',
	plan(suggestion, deps) {
		const refuse = (message: string): Result<RepairPlan, RepairError> =>
			err({ kind: 'unknown_suggestion', suggestionKind: suggestion.kind, message });
		const payload = addOutgoingLinksPayloadSchema.safeParse(suggestion.payload);
		if (!payload.success) {
			return refuse('the add-outgoing-links payload lacks note/inboundSample paths');
		}
		const target = payload.data.inboundSample.find(
			(entry) => entry.trim() !== '' && entry !== payload.data.note,
		);
		if (payload.data.note.trim() === '' || target === undefined) {
			return refuse('the add-outgoing-links payload carries no distinct target note');
		}
		return {
			ok: true,
			value: repairPlanSchema.parse({
				id: deps?.ids?.id ?? nextRepairId('plan'),
				batchId: deps?.ids?.batchId ?? nextRepairId('batch'),
				reason: { suggestionKind: suggestion.kind },
				steps: [
					{
						kind: 'append-link',
						file: payload.data.note,
						linktext: linktextForPath(target),
					},
				],
			}),
		};
	},
};

/** Reads one non-empty string field from an untrusted suggestion payload. */
function payloadString(payload: Readonly<Record<string, unknown>>, key: string): string | null {
	const value = payload[key];
	return typeof value === 'string' && value.trim() !== '' ? value : null;
}

/**
 * strengthen-bridge: append one link on the bridge note (or the payload
 * note) to a member of the other community. The target comes from the
 * payload (`target`/`to`/first inbound sample) or, when the planner
 * snapshot carries communities, from the lexicographically first member of
 * the paired community - never invented when neither source names one.
 */
const strengthenBridge: Planner = {
	kind: 'strengthen-bridge',
	plan(suggestion, deps) {
		const refuse = (message: string): Result<RepairPlan, RepairError> =>
			err({ kind: 'unknown_suggestion', suggestionKind: suggestion.kind, message });
		const payload = suggestion.payload;
		const source = payloadString(payload, 'bridgeNote') ?? payloadString(payload, 'note');
		if (source === null) {
			return refuse('the strengthen-bridge payload lacks a note/bridgeNote path');
		}
		let target =
			payloadString(payload, 'target') ??
			payloadString(payload, 'to') ??
			(Array.isArray(payload['inboundSample'])
				? (payload['inboundSample'] as unknown[]).find(
						(entry): entry is string => typeof entry === 'string' && entry.trim() !== '',
					) ?? null
				: null);
		if (target === null && deps?.communities !== undefined && Array.isArray(payload['communities'])) {
			const communities = (payload['communities'] as unknown[]).filter(
				(entry): entry is number => typeof entry === 'number',
			);
			const sourceCommunity = deps.communities.get(source);
			const other =
				communities.find((entry) => entry !== sourceCommunity) ?? communities[0];
			if (other !== undefined) {
				const candidates = [...deps.communities.entries()]
					.filter(([path, community]) => community === other && path !== source)
					.map(([path]) => path)
					.sort(compareCodeUnits);
				target = candidates[0] ?? null;
			}
		}
		if (target === null || target === source) {
			return refuse('the strengthen-bridge payload carries no distinct target note');
		}
		return {
			ok: true,
			value: repairPlanSchema.parse({
				id: deps?.ids?.id ?? nextRepairId('plan'),
				batchId: deps?.ids?.batchId ?? nextRepairId('batch'),
				reason: { suggestionKind: suggestion.kind },
				steps: [
					{
						kind: 'append-link',
						file: source,
						linktext: linktextForPath(target),
					},
				],
			}),
		};
	},
};

/** The frozen registration order; a later repair kind appends exactly one entry here. */
export const REPAIR_PLANNERS: readonly Planner[] = Object.freeze([
	addReciprocal,
	tripleRelink,
	resolveConflict,
	propagateTags,
	createMoc,
	reconnectOrphan,
	addOutgoingLinks,
	strengthenBridge,
]);

/** Kind -> planner. A duplicate kind would keep the first; a test pins uniqueness. */
const PLANNERS_BY_KIND: ReadonlyMap<SuggestionKind, Planner> = new Map(
	REPAIR_PLANNERS.map((planner) => [planner.kind, planner]),
);

/** Canonical step order: file path by code unit, so a plan is stable for tests and diffs. */
function canonicalSteps(steps: readonly RepairStep[]): RepairStep[] {
	return [...steps].sort((a, b) => compareCodeUnits(a.file, b.file));
}

/**
 * Maps one suggestion to a validated plan. Unknown kinds and malformed payloads
 * are typed rejections, never a throw and never a silently empty plan.
 */
export async function planForSuggestion(
	suggestion: Suggestion,
	ids: PlanIds = {},
	deps: PlannerDeps = {},
): Promise<Result<RepairPlan, RepairError>> {
	const planner = PLANNERS_BY_KIND.get(suggestion.kind);
	if (planner === undefined) {
		return err({ kind: 'unknown_suggestion', suggestionKind: suggestion.kind });
	}
	const planned = await planner.plan(suggestion, { ...deps, ids: { ...deps.ids, ...ids } });
	if (!planned.ok) return planned;
	return {
		ok: true,
		value: {
			...planned.value,
			id: ids.id ?? planned.value.id,
			batchId: ids.batchId ?? planned.value.batchId,
			steps: planner.ordered === true ? planned.value.steps : canonicalSteps(planned.value.steps),
		},
	};
}
