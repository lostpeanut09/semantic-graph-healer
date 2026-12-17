/**
 * Semantic-conflict resolution: an ordered candidate list derived from the merged
 * typed-edge store, plus the confidence gate.
 *
 * The gate decides only what may be pre-selected or auto-suggested - never what
 * is applied. A destructive resolution always needs an explicit winner from the
 * user, so `gateDecision().preselect` is optional input to a later choice, never
 * a requirement of the plan builder.
 *
 * Storage-merge nuance: `mergeEdges` keys on `(source, target, kind)`, so an
 * explicit and an inferred edge to the same target coexist. The kind-priority
 * order below is a display/winner-default tie-break between equal confidences,
 * NOT the storage merge - it never claims one edge replaced another.
 */
import * as z from 'zod/mini';
import type { EdgeKind, TypedEdge } from '../../model/graph';
import { err, type Result } from '../../model/errors';
import { compareCodeUnits } from '../detection/id';
import { DEFAULT_REPAIR_CONSTANTS, type RepairConstants } from './constants';
import {
	applyBodyLinkRemove,
	applyFrontmatterLinkRemove,
	applyFrontmatterValueRewrite,
	repairErrorFromLinkEdit,
} from './linkEdit';
import {
	nextRepairId,
	repairPlanSchema,
	type RepairError,
	type RepairPlan,
	type RepairStep,
	type RepairVault,
} from './repairPlan';
import type { LinkResolver, MetadataOracle } from './tripleRelink';

/** A user's winner/loser choice; the gate's preselect is never required to build one. */
export interface ConflictChoice {
	readonly winner: ConflictCandidate;
	readonly loser?: ConflictCandidate;
	readonly keepBoth?: boolean;
}

/** Everything a conflict-resolution plan needs; all collaborators injected. */
export interface ConflictResolutionDeps {
	readonly vault: RepairVault;
	readonly links: LinkResolver;
	readonly metadata: MetadataOracle;
	readonly edges: EdgeProvider;
	readonly constants?: RepairConstants;
	readonly ids?: { readonly id?: string; readonly batchId?: string };
}

/** The merged typed-edge store, produced at runtime by the service for one note. */
export type EdgeProvider = (path: string) => readonly TypedEdge[];

/** One value or direction competing for the same key, with its evidence. */
export interface ConflictCandidate {
	readonly kind: EdgeKind;
	readonly confidence: number;
	readonly provenance: TypedEdge['provenance'];
	readonly provenanceKey?: string;
	readonly linktext: string;
	readonly value: string;
	readonly explanation: string;
}

/** What the gate concluded: an optional pre-selection and the data-derived why. */
export interface GateDecision {
	readonly preselect: ConflictCandidate | null;
	readonly explanation: string;
}

/** Kind priority for equal confidences: explicit beats every inferred kind. */
const KIND_PRIORITY: Readonly<Record<EdgeKind, number>> = {
	explicit: 0,
	inferred: 1,
	semantic: 2,
	ai_generated: 3,
};

/** Two decimals, so explanations are stable and locale-free. */
function formatConfidence(value: number): string {
	return value.toFixed(2);
}

/** The path part of an authored link text: `[[A|alias]]` and `[[A#h]]` both read `A`. */
function innerLinktext(text: string): string {
	const trimmed = text.trim();
	const inner = trimmed.startsWith('[[') && trimmed.endsWith(']]') ? trimmed.slice(2, -2) : trimmed;
	const bar = inner.indexOf('|');
	return bar === -1 ? inner : inner.slice(0, bar);
}

/** Renders one candidate's evidence; derived from candidate fields only, never note content. */
export function explainCandidate(candidate: ConflictCandidate): string {
	const key = candidate.provenanceKey === undefined ? '' : ` under key ${candidate.provenanceKey}`;
	return `${candidate.kind} ${candidate.provenance} "${candidate.linktext}"${key} @ ${formatConfidence(candidate.confidence)}`;
}

/**
 * The deterministic candidate order: confidence descending first; equal
 * confidences break on kind priority; then linktext and value by code unit so
 * the result never depends on input order.
 */
export function compareCandidates(a: ConflictCandidate, b: ConflictCandidate): number {
	if (a.confidence !== b.confidence) return b.confidence - a.confidence;
	const byKind = KIND_PRIORITY[a.kind] - KIND_PRIORITY[b.kind];
	if (byKind !== 0) return byKind;
	const byLinktext = compareCodeUnits(a.linktext, b.linktext);
	if (byLinktext !== 0) return byLinktext;
	return compareCodeUnits(a.value, b.value);
}

/** A sorted copy of the candidate list, never mutating the caller's array. */
export function orderCandidates(candidates: readonly ConflictCandidate[]): ConflictCandidate[] {
	return [...candidates].sort(compareCandidates);
}

/**
 * The confidence gate. A winner is pre-selected only when its confidence meets
 * the minimum, its margin over the runner-up meets the minimum, and the
 * ai-never-auto rule allows it. Below the gate there is NO default at all.
 */
export function gateDecision(
	candidates: readonly ConflictCandidate[],
	constants: RepairConstants = DEFAULT_REPAIR_CONSTANTS,
): GateDecision {
	const ordered = orderCandidates(candidates);
	const winner = ordered[0];
	if (winner === undefined) {
		return { preselect: null, explanation: 'no pre-selection: there are no candidates to rank' };
	}
	const runnerUp = ordered[1];
	const margin = runnerUp === undefined ? null : winner.confidence - runnerUp.confidence;
	const { autoSuggestMin, minMargin, aiNeverAuto } = constants.conflict;
	const hasExplicit = ordered.some((candidate) => candidate.kind === 'explicit');
	if (winner.confidence < autoSuggestMin) {
		return {
			preselect: null,
			explanation: `no pre-selection: highest confidence ${formatConfidence(winner.confidence)} (${winner.kind}) < ${formatConfidence(autoSuggestMin)} minimum; all shown`,
		};
	}
	if (margin !== null && margin < minMargin) {
		return {
			preselect: null,
			explanation: `no pre-selection: margin ${formatConfidence(margin)} (${formatConfidence(winner.confidence)} vs ${formatConfidence(runnerUp?.confidence ?? 0)}) < ${formatConfidence(minMargin)} minimum; all shown`,
		};
	}
	if (aiNeverAuto && winner.kind === 'ai_generated' && hasExplicit) {
		return {
			preselect: null,
			explanation:
				'no pre-selection: ai_generated never wins over an explicit candidate',
		};
	}
	const marginText = margin === null ? 'with no runner-up' : `with margin ${formatConfidence(margin)}`;
	return {
		preselect: winner,
		explanation: `pre-selected ${winner.kind} "${winner.linktext}" @ ${formatConfidence(winner.confidence)} ${marginText}`,
	};
}

// ---------------------------------------------------------------------------
// Payload -> candidates
// ---------------------------------------------------------------------------

/** R1's payload: a multi-value frontmatter key. */
const multiValuePayloadSchema = z.object({
	note: z.string(),
	key: z.string(),
	values: z.array(z.string()),
});

/** R4's payload: one target linked under contradictory directions. */
const relationPayloadSchema = z.object({
	note: z.string(),
	target: z.string(),
	keys: z.array(z.string()),
});

/** A parsed conflict payload, tagged by its shape. */
export type ConflictPayload =
	| {
			readonly shape: 'multi-value';
			readonly note: string;
			readonly key: string;
			readonly values: readonly string[];
	  }
	| {
			readonly shape: 'contradictory-relation';
			readonly note: string;
			readonly target: string;
			readonly keys: readonly string[];
	  };

/**
 * Validates a detection payload defensively: only the two documented shapes are
 * accepted, every leaf is a string, and anything else is a typed rejection.
 */
export function parseConflictPayload(raw: unknown): Result<ConflictPayload, RepairError> {
	const multi = multiValuePayloadSchema.safeParse(raw);
	if (multi.success) {
		return { ok: true, value: { shape: 'multi-value', ...multi.data } };
	}
	const relation = relationPayloadSchema.safeParse(raw);
	if (relation.success) {
		return { ok: true, value: { shape: 'contradictory-relation', ...relation.data } };
	}
	return err({
		kind: 'unknown_suggestion',
		suggestionKind: 'resolve-conflict',
		message: 'the resolve-conflict payload is neither {note,key,values} nor {note,target,keys}',
	});
}

/** One candidate from the edge store, falling back to the authored value. */
function candidateFrom(
	note: string,
	edges: readonly TypedEdge[],
	key: string,
	value: string,
): ConflictCandidate {
	const wanted = innerLinktext(value);
	// R1's values are link texts (`[[B]]`), R4's are resolved target paths (`B.md`):
	// one edge matches when either the authored inner text or the resolved target agrees.
	// mergeEdges keeps explicit and inferred edges for one (source, target), so the
	// match is the BEST-ranked one (kind priority, then confidence), never array order.
	const match = edges
		.filter(
			(entry) =>
				entry.source === note &&
				entry.provenanceKey === key &&
				(entry.target === value || innerLinktext(entry.linktext) === wanted),
		)
		.reduce<TypedEdge | undefined>((best, entry) => {
			if (best === undefined) return entry;
			const byKind = KIND_PRIORITY[entry.kind] - KIND_PRIORITY[best.kind];
			if (byKind !== 0) return byKind < 0 ? entry : best;
			return entry.confidence > best.confidence ? entry : best;
		}, undefined);
	if (match === undefined) {
		// A value the user authored in frontmatter with no typed edge behind it:
		// it is explicit by construction, and the explanation says so.
		const base = {
			kind: 'explicit' as const,
			confidence: 1,
			provenance: 'frontmatter' as const,
			linktext: value,
			value,
		};
		return {
			...base,
			explanation: `${explainCandidate({ ...base, explanation: '' })} (no typed edge)`,
		};
	}
	const base = {
		kind: match.kind,
		confidence: match.confidence,
		provenance: match.provenance,
		...(match.provenanceKey === undefined ? {} : { provenanceKey: match.provenanceKey }),
		linktext: match.linktext,
		value,
	};
	return { ...base, explanation: explainCandidate({ ...base, explanation: '' }) };
}

/**
 * One candidate per payload value (R1) or per contradictory direction (R4),
 * read from the injected merged-edge provider for the payload note. The result
 * is always ordered by {@link compareCandidates}.
 */
export function candidatesFor(
	payload: unknown,
	edges: EdgeProvider,
): Result<readonly ConflictCandidate[], RepairError> {
	const parsed = parseConflictPayload(payload);
	if (!parsed.ok) return parsed;
	const conflict = parsed.value;
	const fromNote = edges(conflict.note);
	if (conflict.shape === 'multi-value') {
		const { note, key, values } = conflict;
		return {
			ok: true,
			value: values.map((value) => candidateFrom(note, fromNote, key, value)).sort(compareCandidates),
		};
	}
	const { note, target, keys } = conflict;
	return {
		ok: true,
		value: keys.map((key) => candidateFrom(note, fromNote, key, target)).sort(compareCandidates),
	};
}

// ---------------------------------------------------------------------------
// A winner/loser choice -> one executable RepairPlan
// ---------------------------------------------------------------------------

/** Identity of a candidate for membership checks: every ranked field. */
function sameCandidate(a: ConflictCandidate, b: ConflictCandidate): boolean {
	return (
		a.kind === b.kind &&
		a.confidence === b.confidence &&
		a.value === b.value &&
		a.linktext === b.linktext &&
		a.provenanceKey === b.provenanceKey
	);
}

/**
 * The one step that resolves a conflict: a value rewrite for a multi-value key,
 * or a removal of the losing link (frontmatter or body) for a contradiction.
 *
 * Integration-provenance candidates are derived evidence, not authored content:
 * a step built from one would guess which body/frontmatter token to delete, so
 * both conflict shapes refuse typed before any step exists (T-12-16).
 */
function conflictStep(
	conflict: ConflictPayload,
	winner: ConflictCandidate,
	loser: ConflictCandidate,
): Result<RepairStep, RepairError> {
	if (winner.provenance === 'integration' || loser.provenance === 'integration') {
		return err({
			kind: 'unknown_suggestion',
			suggestionKind: 'resolve-conflict',
			message: 'conflict candidates derived from an integration edge cannot be auto-repaired',
		});
	}
	if (conflict.shape === 'multi-value') {
		return {
			ok: true,
			value: {
				kind: 'frontmatter-value-rewrite',
				file: conflict.note,
				key: conflict.key,
				from: loser.value,
				to: winner.value,
				predicate: 'frontmatter-value-holds-from',
			},
		};
	}
	const linktext = innerLinktext(loser.linktext);
	if (loser.provenance === 'frontmatter') {
		const key =
			loser.provenanceKey ??
			conflict.keys.find((entry) => entry !== winner.provenanceKey) ??
			conflict.keys[0];
		if (key === undefined) {
			return err({
				kind: 'pre_state_mismatch',
				path: conflict.note,
				message: 'the losing direction carries no frontmatter key to remove',
			});
		}
		return {
			ok: true,
			value: {
				kind: 'frontmatter-link-remove',
				file: conflict.note,
				key,
				linktext,
				predicate: 'frontmatter-key-holds-token',
			},
		};
	}
	return {
		ok: true,
		value: {
			kind: 'body-link-remove',
			file: conflict.note,
			linktext,
			predicate: 'body-holds-token',
		},
	};
}

/** Dry-runs one step against the file it names, before any plan is returned. */
async function checkStepPreState(
	step: RepairStep,
	vault: RepairVault,
): Promise<Result<void, RepairError>> {
	let content: string;
	try {
		content = await vault.read(step.file);
	} catch (cause) {
		return err({
			kind: 'vault',
			path: step.file,
			message: cause instanceof Error ? cause.message : String(cause),
		});
	}
	switch (step.kind) {
		case 'frontmatter-value-rewrite': {
			const applied = applyFrontmatterValueRewrite(content, {}, step.key, step.from, step.to);
			return applied.ok ? { ok: true, value: undefined } : err(repairErrorFromLinkEdit(step.file, applied.error));
		}
		case 'frontmatter-link-remove': {
			const applied = applyFrontmatterLinkRemove(content, {}, step.key, step.linktext);
			return applied.ok ? { ok: true, value: undefined } : err(repairErrorFromLinkEdit(step.file, applied.error));
		}
		case 'body-link-remove': {
			const applied = applyBodyLinkRemove(content, step.linktext);
			return applied.ok ? { ok: true, value: undefined } : err(repairErrorFromLinkEdit(step.file, applied.error));
		}
		default:
			return { ok: true, value: undefined };
	}
}

/** Builds the schema-validated plan with the choice recorded as data. */
function buildConflictPlan(args: {
	readonly conflict: ConflictPayload;
	readonly steps: readonly RepairStep[];
	readonly interpretation: string;
	readonly winner: ConflictCandidate;
	readonly loser?: ConflictCandidate;
	readonly deps: ConflictResolutionDeps;
}): Result<RepairPlan, RepairError> {
	const { steps, interpretation, winner, loser, deps } = args;
	// Runtime-unique fallback: a shape-derived id would repeat in a later session
	// and overwrite the earlier journal record (MD-01).
	const id = deps.ids?.id ?? nextRepairId('plan');
	const batchId = deps.ids?.batchId ?? nextRepairId('batch');
	const explanations = [winner.explanation, ...(loser === undefined ? [] : [loser.explanation])];
	const parsed = repairPlanSchema.safeParse({
		id,
		batchId,
		reason: {
			suggestionKind: 'resolve-conflict',
			interpretation,
			destructive: steps.length > 0,
			explanations,
		},
		steps,
	});
	if (!parsed.success) {
		return err({
			kind: 'unknown_suggestion',
			suggestionKind: 'resolve-conflict',
			message: `the conflict plan is malformed: ${parsed.error.issues
				.map((issue) => issue.message)
				.join('; ')}`,
		});
	}
	return { ok: true, value: parsed.data };
}

/**
 * Maps one explicit winner/loser choice to a validated plan the executor can run.
 *
 * The gate never decides here: `choice.winner` is required and must be one of the
 * ranked candidates, `choice.loser` defaults to the best remaining candidate, and
 * `keepBoth` records a zero-step non-destructive plan. An unknown payload shape
 * is a typed rejection, never an empty plan.
 */
export async function planConflictResolution(
	payload: unknown,
	choice: ConflictChoice,
	deps: ConflictResolutionDeps,
): Promise<Result<RepairPlan, RepairError>> {
	const parsed = parseConflictPayload(payload);
	if (!parsed.ok) return parsed;
	const conflict = parsed.value;
	if (choice.winner === undefined) {
		return err({
			kind: 'unknown_suggestion',
			suggestionKind: 'resolve-conflict',
			message: 'a conflict resolution needs an explicit winner; the gate only pre-selects',
		});
	}
	const candidates = candidatesFor(payload, deps.edges);
	if (!candidates.ok) return candidates;
	const ordered = orderCandidates(candidates.value);
	const winnerIndex = ordered.findIndex((entry) => sameCandidate(entry, choice.winner));
	if (winnerIndex === -1) {
		return err({
			kind: 'pre_state_mismatch',
			path: conflict.note,
			message: 'the chosen winner is not one of the conflict candidates',
		});
	}
	const winner = ordered[winnerIndex];
	if (winner === undefined) {
		return err({
			kind: 'pre_state_mismatch',
			path: conflict.note,
			message: 'the chosen winner is not one of the conflict candidates',
		});
	}
	if (choice.keepBoth === true) {
		return buildConflictPlan({ conflict, steps: [], interpretation: 'keep-both', winner, deps });
	}
	const loser = choice.loser ?? ordered.find((_, index) => index !== winnerIndex);
	if (loser === undefined) {
		return err({
			kind: 'pre_state_mismatch',
			path: conflict.note,
			message: 'a conflict needs two candidates; there is nothing to resolve against',
		});
	}
	const explicitLoser = choice.loser;
	if (explicitLoser !== undefined) {
		// An explicit loser must be a ranked candidate and must differ from the winner:
		// a loser equal to the winner would rewrite the winner's value to itself and
		// then remove it, the opposite of the user's choice.
		const loserIndex = ordered.findIndex((entry) => sameCandidate(entry, explicitLoser));
		if (loserIndex === -1) {
			return err({
				kind: 'pre_state_mismatch',
				path: conflict.note,
				message: 'the chosen loser is not one of the conflict candidates',
			});
		}
		if (loserIndex === winnerIndex) {
			return err({
				kind: 'pre_state_mismatch',
				path: conflict.note,
				message: 'the winner and the loser must be different candidates',
			});
		}
	}
	const step = conflictStep(conflict, winner, loser);
	if (!step.ok) return step;
	const preState = await checkStepPreState(step.value, deps.vault);
	if (!preState.ok) return preState;
	return buildConflictPlan({
		conflict,
		steps: [step.value],
		interpretation: 'winner-loser',
		winner,
		loser,
		deps,
	});
}

