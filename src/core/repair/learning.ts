/**
 * Adaptive learning (REP-12): sparse per-kind weights learned from accepted and
 * ignored repair suggestions.
 *
 * Accepted outcomes multiply a kind's weight by 1.1, ignored outcomes by 0.9,
 * always clamped to [0.1, 2.0]; a weight that lands exactly on the neutral 1.0
 * is dropped from the persisted record, so `data.json` only ever carries
 * non-default entries. This module is pure: it owns the arithmetic and the
 * canonical form, never the persistence. Every write goes through the settings
 * merge-on-write path (re-read raw `data.json`, patch the `repair` section,
 * save, reparse) - there is deliberately no persistence call here, so
 * a learning write can never clobber a concurrent sync edit (T-08-05).
 * Poisoned entries (non-finite, non-numeric, unknown kinds) are dropped per
 * entry by {@link canonicalizeLearnedWeights}; siblings always survive (T-08-06).
 *
 * Weights are advisory only: applied multiplicatively at suggestion-scoring
 * and batch-gate time by the service layer, never inside detectors - detector
 * output is byte-identical with weights present or absent.
 */
import type { SuggestionKind } from '../detection/types';

/** The persisted sparse record: only non-default (not exactly 1.0) weights are stored. */
export type LearnedWeights = Readonly<Record<string, number>>;

/** Which feedback moved a weight. */
export type LearningDirection = 'accepted' | 'ignored';

/**
 * The persistence port the repair service feeds: read the live record, record
 * one feedback outcome. The production implementation lives in the plugin
 * wiring and writes only through the settings merge-on-write path; tests fake
 * it with the pure {@link adjust} above.
 */
export interface LearningPort {
	weights(): LearnedWeights;
	record(kind: SuggestionKind, direction: LearningDirection): Promise<void>;
}

/** Accepted suggestions raise their kind's weight by this factor. */
const ACCEPTED_MULTIPLIER = 1.1;

/** Ignored suggestions lower their kind's weight by this factor. */
const IGNORED_MULTIPLIER = 0.9;

/** Inclusive weight bounds; repeated feedback saturates here, never beyond. */
const WEIGHT_MIN = 0.1;
const WEIGHT_MAX = 2.0;

/** The neutral weight: absent entries mean exactly this, and it is never persisted. */
const WEIGHT_DEFAULT = 1;

/**
 * Every suggestion kind a weight can name, in canonical persisted order. Mirrors
 * the batch gate table in `batch.ts`; an unknown kind fails closed (dropped on
 * canonicalize, neutral at scoring time) rather than persisting junk keys.
 */
const SUGGESTION_KINDS: readonly SuggestionKind[] = [
	'reconnect-orphan',
	'create-note',
	'triple-relink',
	'add-reciprocal',
	'break-cycle',
	'add-outgoing-links',
	'split-moc',
	'add-middle-link',
	'choose-branch',
	'resolve-conflict',
	'swap-direction',
	'add-children',
	'strengthen-bridge',
	'merge-cluster',
	'consolidate-folder',
	'add-canvas-edge',
	'create-moc',
	'propagate-tags',
];

const KNOWN_KINDS: ReadonlySet<string> = new Set(SUGGESTION_KINDS);

/** Bounds one weight into [0.1, 2.0]; a non-finite input reads as the neutral default. */
export function clampWeight(value: number): number {
	if (!Number.isFinite(value)) return WEIGHT_DEFAULT;
	return Math.min(WEIGHT_MAX, Math.max(WEIGHT_MIN, value));
}

/**
 * The one canonical persisted form of a weights record, from any untrusted
 * shape: known kinds only, finite numbers only (dropped per entry, never
 * rejecting siblings), clamped to [0.1, 2.0], entries equal to 1.0 dropped
 * (sparse), emitted in canonical kind order. Non-object input is the empty
 * record.
 */
export function canonicalizeLearnedWeights(raw: unknown): Record<string, number> {
	if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {};
	const entries = raw as Record<string, unknown>;
	const out: Record<string, number> = {};
	for (const kind of SUGGESTION_KINDS) {
		const value = entries[kind];
		if (typeof value !== 'number' || !Number.isFinite(value)) continue;
		const clamped = clampWeight(value);
		if (clamped === WEIGHT_DEFAULT) continue;
		out[kind] = clamped;
	}
	return out;
}

/**
 * The effective weight for one kind: the stored value clamped, or the neutral
 * default when the kind is absent (or its stored entry is poisoned). Scoring
 * never propagates a non-finite factor.
 */
export function learnedWeightFor(kind: SuggestionKind, weights: LearnedWeights | undefined | null): number {
	const raw = weights?.[kind];
	if (typeof raw !== 'number' || !Number.isFinite(raw)) return WEIGHT_DEFAULT;
	return clampWeight(raw);
}

/**
 * Applies one feedback outcome to a weights record and returns the new canonical
 * record: accepted multiplies by 1.1, ignored by 0.9, clamped, and dropped when
 * the result is exactly the neutral default. Pure - the input is never mutated.
 */
export function adjust(
	kind: SuggestionKind,
	direction: LearningDirection,
	weights: LearnedWeights,
): Record<string, number> {
	const canonical = canonicalizeLearnedWeights(weights);
	if (!KNOWN_KINDS.has(kind)) return canonical;
	const current = learnedWeightFor(kind, canonical);
	const factor = direction === 'accepted' ? ACCEPTED_MULTIPLIER : IGNORED_MULTIPLIER;
	const next = clampWeight(current * factor);
	if (next === WEIGHT_DEFAULT) {
		delete canonical[kind];
	} else {
		canonical[kind] = next;
	}
	return canonicalizeLearnedWeights(canonical);
}

/**
 * Scoring-time application: confidence multiplied by the kind's learned weight.
 * The only sanctioned use site is the repair service (batch gate and suggestion
 * ordering); detectors never receive weights.
 */
export function applyWeight(confidence: number, kind: SuggestionKind, weights: LearnedWeights): number {
	return confidence * learnedWeightFor(kind, weights);
}
