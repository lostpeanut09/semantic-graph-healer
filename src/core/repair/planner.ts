/**
 * The repair planner registry: exactly one {@link Planner} per SuggestionKind,
 * and the only place a detection suggestion becomes a validated RepairPlan.
 *
 * The registry is a Map, not a list scan: an unregistered kind is a typed
 * `unknown_suggestion` rejection - never a throw and never a silently empty
 * plan. A later repair kind is added by appending one entry to
 * {@link REPAIR_PLANNERS}, never by editing the dispatch logic. Steps are
 * canonically ordered by file path with `compareCodeUnits`, the one comparator
 * the core may use (locale-dependent ordering is banned).
 */
import * as z from 'zod/mini';
import { err, type Result } from '../../model/errors';
import { compareCodeUnits } from '../detection/id';
import type { Suggestion, SuggestionKind } from '../detection/types';
import { repairPlanSchema, type RepairError, type RepairPlan, type RepairStep } from './repairPlan';

/** One planner: turns one suggestion kind into a validated plan or a typed rejection. */
export interface Planner {
	readonly kind: SuggestionKind;
	plan(suggestion: Suggestion): Result<RepairPlan, RepairError>;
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

/** The frozen registration order; a later repair kind appends exactly one entry here. */
export const REPAIR_PLANNERS: readonly Planner[] = Object.freeze([addReciprocal]);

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
export function planForSuggestion(
	suggestion: Suggestion,
	ids: PlanIds = {},
): Result<RepairPlan, RepairError> {
	const planner = PLANNERS_BY_KIND.get(suggestion.kind);
	if (planner === undefined) {
		return err({ kind: 'unknown_suggestion', suggestionKind: suggestion.kind });
	}
	const planned = planner.plan(suggestion);
	if (!planned.ok) return planned;
	return {
		ok: true,
		value: {
			...planned.value,
			id: ids.id ?? planned.value.id,
			batchId: ids.batchId ?? planned.value.batchId,
			steps: canonicalSteps(planned.value.steps),
		},
	};
}
