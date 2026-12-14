/**
 * Semantic-conflict resolution: an ordered candidate list derived from the merged
 * typed-edge store, plus the confidence gate that only decides what may be
 * pre-selected - never what is applied.
 *
 * RED stub: the exports below satisfy the test file's imports so the target test
 * fails on its planned assertion; the implementation lands in the GREEN commit.
 */
import type { EdgeKind, TypedEdge } from '../../model/graph';
import { err } from '../../model/errors';
import type { Result } from '../../model/errors';
import type { RepairError } from './repairPlan';

export type EdgeProvider = (path: string) => readonly TypedEdge[];

export interface ConflictCandidate {
	readonly kind: EdgeKind;
	readonly confidence: number;
	readonly provenance: TypedEdge['provenance'];
	readonly provenanceKey?: string;
	readonly linktext: string;
	readonly value: string;
	readonly explanation: string;
}

export interface GateDecision {
	readonly preselect: ConflictCandidate | null;
	readonly explanation: string;
}

export function candidatesFor(
	_payload: unknown,
	_edges: EdgeProvider,
): Result<readonly ConflictCandidate[], RepairError> {
	return err({ kind: 'unknown_suggestion', suggestionKind: 'resolve-conflict' });
}

export function compareCandidates(_a: ConflictCandidate, _b: ConflictCandidate): number {
	return 0;
}

export function gateDecision(_candidates: readonly ConflictCandidate[]): GateDecision {
	return { preselect: null, explanation: 'stub' };
}

export function explainCandidate(_candidate: ConflictCandidate): string {
	return 'stub';
}
