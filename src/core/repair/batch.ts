/**
 * Batch composition and gating over the Phase 07 repair write path (REP-04,
 * REP-06): many suggestions become ONE composed {@link RepairPlan} - one
 * batchId, one memento - executed exactly once by the executor. Per-item
 * states are a mechanical projection of the executor's BatchReport, never a
 * second transaction.
 *
 * Two-phase handshake (the token contract): {@link PreparedBatch} is composed
 * with zero writes and exposes `plan.id` BEFORE any execution, so the caller
 * can mint the confirmation token for that exact plan; execution validates
 * the token against it. Destructive classification is fail-closed: unknown
 * kinds and unknown edge derivations are destructive and finding-only.
 *
 * Same-file composition: steps are grouped per file onto a single
 * before-image. Same-kind steps on one file fold (the executor replays them
 * into one memento entry and one write); mixed-kind steps on one file skip
 * every contributing item with reason `batch-file-conflict` - never silently
 * dropped, never reported applied (OQ-2 pinned).
 */
import { compareCodeUnits } from '../detection/id';
import type { Finding, Suggestion, SuggestionKind } from '../detection/types';
import { mergeEdges, type TypedEdge } from '../../model/graph';
import { DEFAULT_REPAIR_CONSTANTS } from './constants';
import { applyWeight, learnedWeightFor, type LearnedWeights } from './learning';
import {
	nextRepairId,
	repairPlanSchema,
	type BatchReport,
	type RepairPlan,
	type RepairStep,
} from './repairPlan';

/** Every state a batch item can be observed in; the dashboard consumes this vocabulary. */
export type BatchItemState = 'pending' | 'applied' | 'skipped' | 'failed' | 'conflict';

/**
 * One batch item as reported to callers. `files` lists the plan files the item
 * contributes (empty for items skipped before planning); `reason` carries the
 * numbers and the source behind a skip/failure so no UI re-derives them.
 */
export interface BatchItemResult {
	readonly suggestion: Suggestion;
	readonly state: BatchItemState;
	readonly reason?: string;
	readonly files?: readonly string[];
}

/** The full outcome of one executed batch: ids, per-item states and the executor report. */
export interface BatchResult {
	readonly batchId: string;
	readonly planId: string;
	readonly items: readonly BatchItemResult[];
	readonly report: BatchReport;
}

/**
 * One prepared batch: the ONE composed plan (zero writes so far), per-item
 * pending/skipped states, and whether execution needs a confirmation token.
 * `plan.id` is minted here so the modal can name it before anything runs.
 */
export interface PreparedBatch {
	readonly plan: RepairPlan;
	readonly items: readonly BatchItemResult[];
	readonly requiresConfirmation: boolean;
}

/** One not-yet-planned batch entry: a suggestion plus its finding when one exists. */
export interface BatchItemInput {
	readonly suggestion: Suggestion;
	readonly finding?: Finding;
}

/** Inputs a planner already turned into a plan, ready for composition. */
export interface PlannedBatchItem {
	readonly suggestion: Suggestion;
	readonly plan: RepairPlan;
}

/** Where an item's effective confidence comes from (pinned per kind below). */
export type BatchConfidenceSource = 'finding' | 'edge' | 'planner';

/** One row of the gate table: classification, confidence source and threshold for a kind. */
export interface BatchKindClassification {
	readonly kind: string;
	/** Destructive kinds never execute without the confirmation token (fail-closed). */
	readonly destructive: boolean;
	readonly confidenceSource: BatchConfidenceSource;
	readonly threshold: number;
}

/** The shared default threshold: the conflict gate's autoSuggestMin (0.8). */
export const DEFAULT_BATCH_THRESHOLD = DEFAULT_REPAIR_CONSTANTS.conflict.autoSuggestMin;

/**
 * The one gate table, pinned for all 18 suggestion kinds. `triple-relink` is
 * non-destructive at kind level; its `replace-direct` interpretation (and any
 * context carrying removal/rewrite steps) is destructive at plan level - see
 * {@link isDestructivePlan}. Later plans extend this table in the same wave
 * they add or re-source a kind. `propagate-tags` is eligible and
 * non-destructive with planner-supplied coverage as its confidence source;
 * `reconnect-orphan` likewise sources its confidence from the planner (the
 * top-1 choice score, gated inside the planner - see the planner branch of
 * {@link unweightedEffectiveConfidence} for the pre-plan fallback).
 */
export const BATCH_KIND_TABLE: Readonly<Record<SuggestionKind, BatchKindClassification>> =
	Object.freeze({
		'reconnect-orphan': { kind: 'reconnect-orphan', destructive: false, confidenceSource: 'planner', threshold: DEFAULT_BATCH_THRESHOLD },
		'create-note': { kind: 'create-note', destructive: false, confidenceSource: 'finding', threshold: DEFAULT_BATCH_THRESHOLD },
		'triple-relink': { kind: 'triple-relink', destructive: false, confidenceSource: 'edge', threshold: DEFAULT_BATCH_THRESHOLD },
		'add-reciprocal': { kind: 'add-reciprocal', destructive: false, confidenceSource: 'edge', threshold: DEFAULT_BATCH_THRESHOLD },
		'break-cycle': { kind: 'break-cycle', destructive: true, confidenceSource: 'finding', threshold: DEFAULT_BATCH_THRESHOLD },
		'add-outgoing-links': { kind: 'add-outgoing-links', destructive: false, confidenceSource: 'finding', threshold: DEFAULT_BATCH_THRESHOLD },
		'split-moc': { kind: 'split-moc', destructive: false, confidenceSource: 'finding', threshold: DEFAULT_BATCH_THRESHOLD },
		'add-middle-link': { kind: 'add-middle-link', destructive: false, confidenceSource: 'finding', threshold: DEFAULT_BATCH_THRESHOLD },
		'choose-branch': { kind: 'choose-branch', destructive: false, confidenceSource: 'finding', threshold: DEFAULT_BATCH_THRESHOLD },
		'resolve-conflict': { kind: 'resolve-conflict', destructive: true, confidenceSource: 'edge', threshold: DEFAULT_BATCH_THRESHOLD },
		'swap-direction': { kind: 'swap-direction', destructive: true, confidenceSource: 'finding', threshold: DEFAULT_BATCH_THRESHOLD },
		'add-children': { kind: 'add-children', destructive: false, confidenceSource: 'finding', threshold: DEFAULT_BATCH_THRESHOLD },
		'strengthen-bridge': { kind: 'strengthen-bridge', destructive: false, confidenceSource: 'finding', threshold: DEFAULT_BATCH_THRESHOLD },
		'merge-cluster': { kind: 'merge-cluster', destructive: false, confidenceSource: 'finding', threshold: DEFAULT_BATCH_THRESHOLD },
		'consolidate-folder': { kind: 'consolidate-folder', destructive: false, confidenceSource: 'finding', threshold: DEFAULT_BATCH_THRESHOLD },
		'add-canvas-edge': { kind: 'add-canvas-edge', destructive: false, confidenceSource: 'finding', threshold: DEFAULT_BATCH_THRESHOLD },
		'create-moc': { kind: 'create-moc', destructive: false, confidenceSource: 'finding', threshold: DEFAULT_BATCH_THRESHOLD },
		'propagate-tags': { kind: 'propagate-tags', destructive: false, confidenceSource: 'planner', threshold: DEFAULT_BATCH_THRESHOLD },
	});

/** Step kinds that rewrite or remove user content: a plan carrying one is destructive. */
export const DESTRUCTIVE_STEP_KINDS: readonly RepairStep['kind'][] = [
	'frontmatter-value-rewrite',
	'frontmatter-link-remove',
	'body-link-remove',
];

/** Classifies any suggestion-kind string; unknown kinds fail closed (destructive, finding-only). */
export function classifySuggestionKind(kind: string): BatchKindClassification {
	const known = (BATCH_KIND_TABLE as Readonly<Record<string, BatchKindClassification>>)[kind];
	if (known !== undefined) return known;
	return { kind, destructive: true, confidenceSource: 'finding', threshold: DEFAULT_BATCH_THRESHOLD };
}

/** Whether a suggestion kind is destructive at kind level (unknown kinds: yes). */
export function isDestructiveSuggestionKind(kind: string): boolean {
	return classifySuggestionKind(kind).destructive;
}

/** Whether a composed step set needs confirmation: kind, reason flags or destructive step kinds. */
export function isDestructivePlan(plan: RepairPlan): boolean {
	if (plan.reason.destructive === true) return true;
	if (plan.reason.interpretation === 'replace-direct') return true;
	if (isDestructiveSuggestionKind(plan.reason.suggestionKind)) return true;
	return plan.steps.some((step) => DESTRUCTIVE_STEP_KINDS.includes(step.kind));
}

/** Normalizes a bare suggestion or a finding-backed input into {@link BatchItemInput}. */
export function normalizeBatchInput(input: BatchItemInput | Suggestion): BatchItemInput {
	if ('suggestion' in input) return input;
	return { suggestion: input };
}

function formatConfidence(value: number): string {
	return Number.isFinite(value) ? value.toFixed(2) : '0.00';
}

function finiteOrZero(value: number | undefined): number {
	return value !== undefined && Number.isFinite(value) ? value : 0;
}

interface EdgePair {
	readonly source: string;
	readonly target: string;
}

function stringField(payload: Readonly<Record<string, unknown>>, key: string): string | null {
	const value = payload[key];
	return typeof value === 'string' && value.length > 0 ? value : null;
}

/**
 * The involved edges for an edge-backed kind, derived from its payload shape:
 * add-reciprocal = source->target; triple-relink = source->middle,
 * middle->target, source->target; resolve-conflict = edges between the
 * payload pair paths. `null` means the derivation is unknown - the caller
 * fails closed to finding-only confidence plus destructive classification.
 */
function derivedEdgePairs(suggestion: Suggestion): readonly EdgePair[] | null {
	const payload = suggestion.payload;
	switch (suggestion.kind) {
		case 'add-reciprocal': {
			const from = stringField(payload, 'from');
			const to = stringField(payload, 'to');
			return from !== null && to !== null ? [{ source: from, target: to }] : null;
		}
		case 'triple-relink': {
			const source = stringField(payload, 'source');
			const middle = stringField(payload, 'middle');
			const target = stringField(payload, 'target');
			if (source === null || middle === null || target === null) return null;
			return [
				{ source, target: middle },
				{ source: middle, target },
				{ source, target },
			];
		}
		case 'resolve-conflict': {
			const note = stringField(payload, 'note');
			if (note === null) return null;
			const values = payload['values'];
			if (Array.isArray(values)) {
				const pairs: EdgePair[] = [];
				for (const value of values) {
					if (typeof value === 'string' && value.length > 0) {
						pairs.push({ source: note, target: value });
					}
				}
				return pairs.length > 0 ? pairs : null;
			}
			const target = stringField(payload, 'target');
			return target !== null ? [{ source: note, target }] : null;
		}
		default:
			return null;
	}
}

/** What the gate may consult besides the finding: edges and per-kind threshold overrides. */
export interface BatchGateDeps {
	readonly edges?: (path: string) => readonly TypedEdge[];
	readonly thresholds?: Readonly<Partial<Record<string, number>>>;
	/**
	 * REP-12 learned weights, applied multiplicatively after the
	 * max(finding, merged-edge) value and before the threshold compare.
	 * Advisory only: weighting never changes a kind's destructive
	 * classification, so it can never promote past the confirmation token.
	 */
	readonly learnedWeights?: LearnedWeights;
}

/** The effective confidence behind one gate decision, with its source spelled out. */
export interface EffectiveConfidence {
	readonly value: number;
	/** Short source label, e.g. `finding` or `edge (explicit A.md->B.md)`. */
	readonly source: string;
	/** Human-readable numbers behind the value, for UI explanations. */
	readonly detail: string;
	readonly threshold: number;
	readonly destructive: boolean;
}

/**
 * Effective confidence per the pinned confidence-source column: finding-only
 * kinds use `finding.confidence`; edge-backed kinds use
 * max(finding, merged confidence over the derived involved edges) where a
 * missing edge contributes nothing. Merging keeps an explicit edge over an
 * ai_generated one at equal confidence (strict-> first-seen tie via
 * {@link mergeEdges}). Unknown derivations fail closed to the finding value.
 */
function unweightedEffectiveConfidence(
	input: BatchItemInput,
	deps: BatchGateDeps = {},
): EffectiveConfidence {
	const classification = classifySuggestionKind(input.suggestion.kind);
	const threshold = deps.thresholds?.[input.suggestion.kind] ?? classification.threshold;
	const findingValue = finiteOrZero(input.finding?.confidence);
	if (classification.confidenceSource === 'planner') {
		// reconnect-orphan: its real confidence is the planner's top-1 choice
		// score, which only exists once the planner ranks candidates - after
		// this pre-plan gate. The gate therefore falls back to the finding
		// value for eligibility only; the planner re-gates score/margin and
		// its typed skip becomes the item's skipped reason, so a below-gate
		// choice can never reach execution through the finding fallback.
		if (input.suggestion.kind === 'reconnect-orphan') {
			return {
				value: findingValue,
				source: 'planner (choice score computed at plan time; pre-plan finding)',
				detail: `finding confidence ${formatConfidence(findingValue)} used before planning; reconnect-orphan gates the planner top-1 choice score/margin and skips below-gate choices`,
				threshold,
				destructive: classification.destructive,
			};
		}
		// Planner-supplied confidence: the children-coverage ratio carried by
		// the propagate-tags payload (1 - missing/total). A payload that does
		// not carry usable counts fails closed to the finding value.
		const total = input.suggestion.payload['totalChildren'];
		const missing = input.suggestion.payload['missingChildren'];
		if (
			typeof total === 'number' &&
			Number.isFinite(total) &&
			total > 0 &&
			Array.isArray(missing)
		) {
			const coverage = Math.min(1, Math.max(0, 1 - missing.length / total));
			return {
				value: coverage,
				source: 'planner (coverage)',
				detail: `planner coverage ${formatConfidence(coverage)} (${total - missing.length}/${total} children carry the tag); finding ${formatConfidence(findingValue)} not used`,
				threshold,
				destructive: classification.destructive,
			};
		}
		return {
			value: findingValue,
			source: 'finding (planner payload invalid; fail-closed)',
			detail: `finding confidence ${formatConfidence(findingValue)}; no usable coverage in the ${input.suggestion.kind} payload`,
			threshold,
			destructive: classification.destructive,
		};
	}
	if (classification.confidenceSource !== 'edge' || deps.edges === undefined) {
		return {
			value: findingValue,
			source: 'finding',
			detail: `finding confidence ${formatConfidence(findingValue)}`,
			threshold,
			destructive: classification.destructive,
		};
	}
	const pairs = derivedEdgePairs(input.suggestion);
	if (pairs === null) {
		return {
			value: findingValue,
			source: 'finding (edge derivation unknown; fail-closed)',
			detail: `finding confidence ${formatConfidence(findingValue)}; no derived edges for ${input.suggestion.kind}`,
			threshold,
			destructive: true,
		};
	}
	const derived: TypedEdge[] = [];
	for (const pair of pairs) {
		for (const edge of deps.edges(pair.source)) {
			if (edge.target === pair.target || edge.linktext === pair.target) derived.push(edge);
		}
	}
	if (derived.length === 0) {
		return {
			value: findingValue,
			source: 'finding (no derived edge present)',
			detail: `finding confidence ${formatConfidence(findingValue)}; derived edges absent`,
			threshold,
			destructive: classification.destructive,
		};
	}
	// Explicit edges are the merge base: strict-> keeps them on an equal-confidence tie.
	// ai_generated edges never lift eligibility (aiNeverAuto): excluded from the gate max.
	const merged = mergeEdges(
		derived.filter((edge) => edge.kind !== 'explicit' && edge.kind !== 'ai_generated'),
		derived.filter((edge) => edge.kind === 'explicit'),
	);
	let best: TypedEdge | undefined;
	for (const edge of merged) {
		if (best === undefined || edge.confidence > best.confidence) best = edge;
	}
	if (best === undefined) {
		return {
			value: findingValue,
			source: 'finding (no derived edge present)',
			detail: `finding confidence ${formatConfidence(findingValue)}; derived edges absent`,
			threshold,
			destructive: classification.destructive,
		};
	}
	const value = Math.max(findingValue, finiteOrZero(best.confidence));
	return {
		value,
		source: `edge (${best.kind} ${best.source}->${best.target ?? best.linktext}) over finding`,
		detail: `winning edge ${best.kind} ${best.source}->${best.target ?? best.linktext} at ${formatConfidence(best.confidence)}; finding ${formatConfidence(findingValue)}`,
		threshold,
		destructive: classification.destructive,
	};
}

/**
 * The gate's effective confidence: the unweighted max(finding, merged-edge)
 * value, then - when a learned weight for the kind is present - multiplied by
 * that weight (REP-12, advisory only). With no weight (or a neutral one) the
 * result is byte-identical to the unweighted value; the destructive flag and
 * threshold are never altered by weighting.
 */
export function effectiveConfidence(
	input: BatchItemInput,
	deps: BatchGateDeps = {},
): EffectiveConfidence {
	const base = unweightedEffectiveConfidence(input, deps);
	const factor = learnedWeightFor(input.suggestion.kind, deps.learnedWeights);
	if (factor === 1) return base;
	const value = applyWeight(base.value, input.suggestion.kind, deps.learnedWeights ?? {});
	return {
		...base,
		value,
		detail: `${base.detail}; learned weight ${factor} applied at ${formatConfidence(base.value)} -> ${formatConfidence(value)}`,
	};
}

/** One gate verdict: eligibility, destructiveness and the exact reason/explanation strings. */
export interface BatchGateDecision {
	readonly eligible: boolean;
	readonly destructive: boolean;
	readonly effective: EffectiveConfidence;
	/** Present when ineligible; names effective vs threshold values (or the fail-closed cause). */
	readonly reason?: string;
	readonly explanation: string;
}

/**
 * The REP-04 gate for one item, before planning: below-threshold items are
 * ineligible with a reason naming effective vs threshold; destructive items
 * stay eligible for composition but report `requiresConfirmation` - the
 * token itself is enforced at execution against the prepared plan id, since
 * it cannot exist before preparation mints that id.
 */
export function evaluateBatchGate(
	input: BatchItemInput,
	deps: BatchGateDeps = {},
): BatchGateDecision {
	const effective = effectiveConfidence(input, deps);
	if (effective.value < effective.threshold) {
		const reason = `below-threshold: effective confidence ${formatConfidence(effective.value)} (${effective.source}) is below the ${formatConfidence(effective.threshold)} threshold for ${input.suggestion.kind}`;
		return { eligible: false, destructive: effective.destructive, effective, reason, explanation: reason };
	}
	const confirmation = effective.destructive
		? '; destructive classification requires confirmation (confirmation-required) before execution'
		: '';
	const explanation = `eligible: effective confidence ${formatConfidence(effective.value)} (${effective.source}) meets the ${formatConfidence(effective.threshold)} threshold for ${input.suggestion.kind}${confirmation}`;
	return { eligible: true, destructive: effective.destructive, effective, explanation };
}

/** Options for {@link composeBatch}: deterministic ids for tests, otherwise minted. */
export interface ComposeBatchOptions {
	readonly ids?: { readonly id?: string; readonly batchId?: string };
}

/**
 * Composes already-planned items into ONE plan: steps grouped per file (the
 * executor folds same-file same-kind steps into one memento entry), mixed-kind
 * same-file items skipped with `batch-file-conflict`. Never concatenates
 * per-suggestion plans under separate batch ids - the result is one plan,
 * one batchId, one memento.
 */
export function composeBatch(
	planned: readonly PlannedBatchItem[],
	options: ComposeBatchOptions = {},
): PreparedBatch {
	const kindsByFile = new Map<string, Set<string>>();
	const itemsByFile = new Map<string, Set<number>>();
	planned.forEach((item, index) => {
		for (const step of item.plan.steps) {
			let kinds = kindsByFile.get(step.file);
			if (kinds === undefined) {
				kinds = new Set<string>();
				kindsByFile.set(step.file, kinds);
			}
			kinds.add(step.kind);
			let contributors = itemsByFile.get(step.file);
			if (contributors === undefined) {
				contributors = new Set<number>();
				itemsByFile.set(step.file, contributors);
			}
			contributors.add(index);
		}
	});

	const conflictedItems = new Map<number, string>();
	for (const [file, kinds] of kindsByFile) {
		if (kinds.size <= 1) continue;
		const reason = `batch-file-conflict: ${file} carries mixed step kinds (${[...kinds].sort(compareCodeUnits).join(', ')}); one kind per file per batch`;
		for (const index of itemsByFile.get(file) ?? []) conflictedItems.set(index, reason);
	}
	// A second create-file for one path would silently discard the first
	// creation in the executor fold: keep the first, skip later duplicates.
	const createOwner = new Map<string, number>();
	planned.forEach((item, index) => {
		const seen = new Set<string>();
		for (const step of item.plan.steps) {
			if (step.kind !== 'create-file') continue;
			const owner = createOwner.get(step.file);
			if (owner === undefined && !seen.has(step.file)) createOwner.set(step.file, index);
			else if (!conflictedItems.has(index)) {
				conflictedItems.set(
					index,
					`batch-file-conflict: ${step.file} is created more than once in this batch`,
				);
			}
			seen.add(step.file);
		}
	});

	const steps: RepairStep[] = [];
	const items: BatchItemResult[] = [];
	let requiresConfirmation = false;
	planned.forEach((item, index) => {
		const conflictReason = conflictedItems.get(index);
		if (conflictReason !== undefined) {
			items.push({ suggestion: item.suggestion, state: 'skipped', reason: conflictReason, files: [] });
			return;
		}
		if (isDestructivePlan(item.plan)) requiresConfirmation = true;
		const files = [...new Set<string>(item.plan.steps.map((step) => step.file))];
		items.push({ suggestion: item.suggestion, state: 'pending', files });
		steps.push(...item.plan.steps);
	});

	// Canonical per-file order (code units); within a file, input order is the fold order.
	const orderedSteps = steps
		.map((step, index) => ({ step, index }))
		.sort((a, b) => compareCodeUnits(a.step.file, b.step.file) || a.index - b.index)
		.map((entry) => entry.step);

	// Label from the surviving items only: a conflicted kind must not turn a
	// single-kind batch into the 'batch' sentinel.
	const distinctKinds = [
		...new Set<string>(
			planned
				.filter((_, index) => !conflictedItems.has(index))
				.map((item) => item.suggestion.kind),
		),
	];
	const plan = repairPlanSchema.parse({
		id: options.ids?.id ?? nextRepairId('plan'),
		batchId: options.ids?.batchId ?? nextRepairId('batch'),
		reason: {
			suggestionKind: distinctKinds.length === 1 ? (distinctKinds[0] as string) : 'batch',
			...(requiresConfirmation ? { destructive: true } : {}),
			explanations: [`composed batch of ${planned.length} suggestion(s)`],
		},
		steps: orderedSteps,
	});
	return { plan, items, requiresConfirmation };
}

/**
 * Projects executor outcomes onto prepared items, mechanically (RESEARCH Q1):
 * written files on an applied batch -> applied; a conflicted file (rollback
 * conflict, partial batch) -> conflict; the failing file and every file the
 * rollback touched -> failed with the cause in the reason. Skipped items and
 * their reasons pass through untouched.
 */
export function projectBatchItems(
	items: readonly BatchItemResult[],
	report: BatchReport,
): readonly BatchItemResult[] {
	const byPath = new Map(report.files.map((file) => [file.path, file]));
	const causeFile = report.files.find(
		(file) =>
			file.outcome === 'pre-state-mismatch' ||
			file.outcome === 'not-found' ||
			file.outcome === 'conflict',
	);
	return items.map((item): BatchItemResult => {
		if (item.state === 'skipped') return item;
		const files = item.files ?? [];
		const outcomes = files.map((path) => byPath.get(path));
		const conflicted = outcomes.find((outcome) => outcome?.outcome === 'conflict');
		if (conflicted !== undefined) {
			return {
				...item,
				state: 'conflict',
				reason: `conflict: ${conflicted.message ?? `${conflicted.path} could not be restored or verified`}`,
			};
		}
		if (report.state === 'applied' && outcomes.every((outcome) => outcome?.outcome === 'written')) {
			return { ...item, state: 'applied' };
		}
		const failing = outcomes.find(
			(outcome) =>
				outcome?.outcome === 'pre-state-mismatch' || outcome?.outcome === 'not-found',
		);
		if (failing !== undefined) {
			return { ...item, state: 'failed', reason: failing.message ?? `failed at ${failing.path}` };
		}
		const rolledBack = outcomes.some((outcome) => outcome?.outcome === 'rolled-back');
		const causePath = causeFile?.path ?? files[0] ?? 'unknown';
		const causeMessage = report.message ?? causeFile?.message ?? 'batch failed';
		return {
			...item,
			state: 'failed',
			reason: rolledBack
				? `batch rolled back at ${causePath}: ${causeMessage}`
				: causeMessage,
		};
	});
}
