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
import { candidatesFor, gateDecision, type EdgeProvider } from './conflict';
import type { RepairConstants } from './constants';
import { repairPlanSchema, type RepairError, type RepairPlan, type RepairStep } from './repairPlan';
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

let idCounter = 0;

/** Stable-shape unique id; injectable in tests through {@link PlanIds}. */
export function nextRepairId(prefix: 'plan' | 'batch'): string {
	idCounter += 1;
	return `${prefix}-${Date.now().toString(36)}-${idCounter.toString(36)}`;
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

/** The frozen registration order; a later repair kind appends exactly one entry here. */
export const REPAIR_PLANNERS: readonly Planner[] = Object.freeze([
	addReciprocal,
	tripleRelink,
	resolveConflict,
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
	const planned = await planner.plan(suggestion, deps);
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
