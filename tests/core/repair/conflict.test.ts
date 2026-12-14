/**
 * The conflict gate's contract: candidates come from the merged typed-edge store
 * through an injected provider, ordering is deterministic, and the gate only ever
 * decides what may be pre-selected - never what is applied.
 */
import { describe, expect, it } from 'vitest';
import { mergeEdges, type EdgeKind, type TypedEdge } from '../../../src/model/graph';
import {
	candidatesFor,
	compareCandidates,
	explainCandidate,
	gateDecision,
	type ConflictCandidate,
	type EdgeProvider,
} from '../../../src/core/repair/conflict';
import { DEFAULT_REPAIR_CONSTANTS, type RepairConstants } from '../../../src/core/repair/constants';

/** Builds one typed edge with only the fields the test names. */
function edge(overrides: Partial<TypedEdge> & Pick<TypedEdge, 'source' | 'linktext'>): TypedEdge {
	return {
		source: overrides.source,
		target: overrides.target ?? null,
		kind: overrides.kind ?? 'explicit',
		confidence: overrides.confidence ?? 1,
		linktext: overrides.linktext,
		provenance: overrides.provenance ?? 'frontmatter',
		resolved: overrides.resolved ?? true,
		...(overrides.provenanceKey === undefined ? {} : { provenanceKey: overrides.provenanceKey }),
		...(overrides.unresolvedKind === undefined ? {} : { unresolvedKind: overrides.unresolvedKind }),
	};
}

/** An edge provider that records every path it is asked for. */
function providerOf(edgesByPath: Record<string, readonly TypedEdge[]>): {
	edges: EdgeProvider;
	calls: string[];
} {
	const calls: string[] = [];
	return {
		calls,
		edges: (path) => {
			calls.push(path);
			return edgesByPath[path] ?? [];
		},
	};
}

/** A candidate built from the same fields the ordering reads. */
function candidate(kind: EdgeKind, confidence: number, linktext: string, value = linktext): ConflictCandidate {
	const base = {
		kind,
		confidence,
		provenance: 'frontmatter' as const,
		linktext,
		value,
	};
	return { ...base, explanation: explainCandidate({ ...base, explanation: '' }) };
}

describe('candidatesFor', () => {
	it('derives one candidate per payload value from the merged edge store and asks the provider for the note', () => {
		const raw: Record<string, readonly TypedEdge[]> = {
			'A.md': [
				edge({ source: 'A.md', linktext: '[[B]]', provenanceKey: 'up', kind: 'explicit', confidence: 1 }),
				edge({ source: 'A.md', linktext: '[[C]]', provenanceKey: 'up', kind: 'inferred', confidence: 0.6 }),
			],
		};
		const calls: string[] = [];
		// mergeEdges is the storage merge the gate consumes - kind is part of its key.
		const edges: EdgeProvider = (path) => {
			calls.push(path);
			return mergeEdges(raw[path] ?? [], []);
		};
		const result = candidatesFor({ note: 'A.md', key: 'up', values: ['[[B]]', '[[C]]'] }, edges);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(calls).toEqual(['A.md']);
		expect(result.value.map((entry) => entry.kind)).toEqual(['explicit', 'inferred']);
		const winner = result.value[0];
		expect(winner?.explanation).toContain('explicit');
		expect(winner?.explanation).toContain('frontmatter');
		expect(winner?.explanation).toContain('1.00');
		expect(winner?.explanation).toContain('[[B]]');
		expect(winner?.explanation).toContain('up');
	});

	it('derives the up/down candidates for a contradictory relation payload', () => {
		const { edges } = providerOf({
			'A.md': [
				edge({ source: 'A.md', target: 'B.md', linktext: '[[B]]', provenanceKey: 'up', confidence: 1 }),
				edge({ source: 'A.md', target: 'B.md', linktext: '[[B]]', provenanceKey: 'down', confidence: 0.9 }),
			],
		});
		const result = candidatesFor({ note: 'A.md', target: 'B.md', keys: ['down', 'up'] }, edges);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value.map((entry) => entry.provenanceKey)).toEqual(['up', 'down']);
	});

	it('falls back to the authored value as an explicit candidate when no typed edge carries it', () => {
		const { edges } = providerOf({ 'A.md': [] });
		const result = candidatesFor({ note: 'A.md', key: 'cssclass', values: ['wide'] }, edges);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value).toHaveLength(1);
		expect(result.value[0]).toMatchObject({
			kind: 'explicit',
			confidence: 1,
			provenance: 'frontmatter',
			value: 'wide',
		});
	});

	it('rejects an unknown payload shape with a typed error instead of an empty list', () => {
		const { edges } = providerOf({});
		const result = candidatesFor({ note: 'A.md' }, edges);
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error.kind).toBe('unknown_suggestion');
	});
});

describe('compareCandidates', () => {
	it('orders by confidence first, then kind priority, then linktext', () => {
		const list = [
			candidate('inferred', 0.9, '[[B]]'),
			candidate('explicit', 0.9, '[[C]]'),
			candidate('ai_generated', 1, '[[D]]'),
			candidate('explicit', 0.6, '[[E]]'),
			candidate('semantic', 0.9, '[[F]]'),
		];
		const sorted = [...list].sort(compareCandidates);
		expect(sorted.map((entry) => [entry.kind, entry.confidence, entry.linktext])).toEqual([
			['ai_generated', 1, '[[D]]'],
			['explicit', 0.9, '[[C]]'],
			['inferred', 0.9, '[[B]]'],
			['semantic', 0.9, '[[F]]'],
			['explicit', 0.6, '[[E]]'],
		]);
	});

	it('is deterministic across input order: a reversed permutation sorts identically', () => {
		const list = [
			candidate('semantic', 0.5, '[[b]]'),
			candidate('explicit', 0.5, '[[A]]'),
			candidate('ai_generated', 0.9, '[[c]]'),
			candidate('inferred', 0.5, '[[a]]'),
		];
		const one = [...list].sort(compareCandidates);
		const two = [...list].reverse().sort(compareCandidates);
		expect(two).toEqual(one);
	});

	it('breaks a full tie on linktext and then value by code unit', () => {
		const a = candidate('explicit', 1, '[[A]]');
		const b = candidate('explicit', 1, '[[b]]');
		expect(compareCandidates(a, b)).toBeLessThan(0);
		const valueA = candidate('explicit', 1, '[[x]]', 'a');
		const valueB = candidate('explicit', 1, '[[x]]', 'b');
		expect(compareCandidates(valueA, valueB)).toBeLessThan(0);
	});
});

describe('gateDecision', () => {
	it('pre-selects the clear winner and explains the confidence and the margin', () => {
		const decision = gateDecision([candidate('explicit', 0.9, '[[B]]'), candidate('explicit', 0.5, '[[C]]')]);
		expect(decision.preselect?.linktext).toBe('[[B]]');
		expect(decision.explanation).toContain('0.90');
		expect(decision.explanation).toContain('0.40');
	});

	it('pre-selects a lone candidate above the threshold', () => {
		const decision = gateDecision([candidate('explicit', 0.9, '[[B]]')]);
		expect(decision.preselect?.linktext).toBe('[[B]]');
	});

	it('returns no default below the confidence minimum', () => {
		const decision = gateDecision([candidate('explicit', 0.7, '[[B]]'), candidate('explicit', 0.2, '[[C]]')]);
		expect(decision.preselect).toBeNull();
		expect(decision.explanation).toContain('0.80');
	});

	it('returns no default when the margin is too small', () => {
		const decision = gateDecision([candidate('explicit', 0.9, '[[B]]'), candidate('explicit', 0.8, '[[C]]')]);
		expect(decision.preselect).toBeNull();
		expect(decision.explanation).toContain('0.20');
	});

	it('never pre-selects ai_generated over an explicit candidate, even at 1.0 vs 0.6', () => {
		const decision = gateDecision([
			candidate('ai_generated', 1, '[[B]]'),
			candidate('explicit', 0.6, '[[C]]'),
		]);
		expect(decision.preselect).toBeNull();
		expect(decision.explanation).toContain('ai_generated');
		// The rule is about the explicit alternative, not about ai_generated as such.
		expect(gateDecision([candidate('ai_generated', 1, '[[B]]')]).preselect?.linktext).toBe('[[B]]');
	});

	it('injects the constants: a stricter threshold turns a 0.9 winner into no default', () => {
		const strict: RepairConstants = {
			...DEFAULT_REPAIR_CONSTANTS,
			conflict: { autoSuggestMin: 0.95, minMargin: 0.1, aiNeverAuto: true },
		};
		const decision = gateDecision(
			[candidate('explicit', 0.9, '[[B]]'), candidate('explicit', 0.5, '[[C]]')],
			strict,
		);
		expect(decision.preselect).toBeNull();
	});

	it('returns no default for an empty candidate list', () => {
		const decision = gateDecision([]);
		expect(decision.preselect).toBeNull();
		expect(decision.explanation.length).toBeGreaterThan(0);
	});
});

describe('the storage-merge nuance', () => {
	it('documents that kind is part of the merge key: explicit and inferred edges to one target coexist', () => {
		const explicit = edge({ source: 'A.md', target: 'B.md', linktext: '[[B]]', kind: 'explicit', confidence: 1 });
		const inferred = edge({
			source: 'A.md',
			target: 'B.md',
			linktext: '[[B]]',
			kind: 'inferred',
			confidence: 0.6,
		});
		const merged = mergeEdges([inferred], [explicit]);
		expect(merged).toHaveLength(2);
		expect(new Set(merged.map((entry) => entry.kind))).toEqual(new Set(['explicit', 'inferred']));
		// Within one kind the merge keeps the highest confidence: that is the only merge.
		const sameKind = mergeEdges(
			[edge({ source: 'A.md', target: 'B.md', linktext: '[[B]]', confidence: 0.7 })],
			[edge({ source: 'A.md', target: 'B.md', linktext: '[[B]]', confidence: 0.9 })],
		);
		expect(sameKind).toHaveLength(1);
		expect(sameKind[0]?.confidence).toBe(0.9);
		// The kind-priority order ranks coexisting edges for display; it does not claim one replaced the other.
		expect(
			compareCandidates(
				candidate('explicit', 0.6, '[[B]]'),
				candidate('inferred', 0.6, '[[B]]'),
			),
		).toBeLessThan(0);
	});
});
