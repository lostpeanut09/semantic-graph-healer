/**
 * The conflict gate's contract: candidates come from the merged typed-edge store
 * through an injected provider, ordering is deterministic, and the gate only ever
 * decides what may be pre-selected - never what is applied.
 */
import { describe, expect, it } from 'vitest';
import type { App } from 'obsidian';
import { parseLinktext } from 'obsidian';
import { mergeEdges, type EdgeKind, type TypedEdge } from '../../../src/model/graph';
import {
	candidatesFor,
	compareCandidates,
	explainCandidate,
	gateDecision,
	planConflictResolution,
	type ConflictCandidate,
	type ConflictResolutionDeps,
	type EdgeProvider,
} from '../../../src/core/repair/conflict';
import { DEFAULT_REPAIR_CONSTANTS, type RepairConstants } from '../../../src/core/repair/constants';
import { RepairExecutor } from '../../../src/core/repair/executor';
import { planForSuggestion } from '../../../src/core/repair/planner';
import type {
	BatchReport,
	HistoryEntry,
	HistoryPort,
	MementoBatch,
	MementoPort,
} from '../../../src/core/repair/repairPlan';
import { repairPlanSchema } from '../../../src/core/repair/repairPlan';
import type { LinkResolver, MetadataOracle } from '../../../src/core/repair/tripleRelink';
import { SerialQueue } from '../../../src/infra/serialQueue';
import { createRepairVault, type RepairVaultFixture } from '../../fixtures/repairVault';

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

	it('reads a candidate from the best-ranked edge, not the first one the provider emitted', () => {
		// mergeEdges keys on (source, target, kind), so both edges coexist: the
		// candidate must take the explicit one even though the inferred one is first.
		const edges: EdgeProvider = () => [
			edge({ source: 'A.md', target: 'B.md', linktext: '[[B]]', provenanceKey: 'up', kind: 'inferred', confidence: 0.99 }),
			edge({ source: 'A.md', target: 'B.md', linktext: '[[B]]', provenanceKey: 'up', kind: 'explicit', confidence: 0.5 }),
		];
		const result = candidatesFor({ note: 'A.md', key: 'up', values: ['[[B]]'] }, edges);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value[0]?.kind).toBe('explicit');
		expect(result.value[0]?.confidence).toBe(0.5);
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

// ---------------------------------------------------------------------------
// Plan mapping: a winner/loser choice becomes one executable RepairPlan
// ---------------------------------------------------------------------------

/** In-memory journal implementing the port. */
class MemoryMemento implements MementoPort {
	readonly batches = new Map<string, MementoBatch>();
	readonly reports = new Map<string, BatchReport>();

	async prepare(batch: MementoBatch): Promise<void> {
		this.batches.set(batch.batchId, { ...batch, files: [...batch.files] });
	}

	async markApplied(batchId: string): Promise<void> {
		this.transition(batchId, 'applied');
	}

	async markUndone(batchId: string): Promise<void> {
		this.transition(batchId, 'undone');
	}

	async markRolledBack(batchId: string, report: BatchReport): Promise<void> {
		this.reports.set(batchId, report);
		this.transition(batchId, 'rolled-back');
	}

	async markPartial(batchId: string, report: BatchReport): Promise<void> {
		this.reports.set(batchId, report);
		this.transition(batchId, 'partial');
	}

	async scanPrepared(): Promise<readonly MementoBatch[]> {
		return [...this.batches.values()].filter((batch) => batch.state === 'prepared');
	}

	async load(batchId: string): Promise<MementoBatch | null> {
		return this.batches.get(batchId) ?? null;
	}

	private transition(batchId: string, state: MementoBatch['state']): void {
		const batch = this.batches.get(batchId);
		if (batch === undefined) throw new Error(`no batch ${batchId}`);
		this.batches.set(batchId, { ...batch, state });
	}
}

/** Session history implementing the port. */
class MemoryHistory implements HistoryPort {
	readonly entries: HistoryEntry[] = [];

	record(entry: HistoryEntry): void {
		this.entries.push(entry);
	}

	list(): readonly HistoryEntry[] {
		return this.entries;
	}
}

/** The vault resolution primitives, backed by Obsidian's own mock implementation. */
function resolverFor(app: App): LinkResolver {
	return {
		parseLinktext: (link) => parseLinktext(link),
		linktextPath: (link) => parseLinktext(link).path,
		resolveLinkpath: (linkpath, sourcePath) =>
			app.metadataCache.getFirstLinkpathDest(linkpath, sourcePath)?.path ?? null,
		fileToLinktext: (targetPath, sourcePath) => {
			const target = app.vault.getFileByPath(targetPath);
			return target === null
				? targetPath.replace(/\.md$/u, '')
				: app.metadataCache.fileToLinktext(target, sourcePath, true);
		},
	};
}

/** The real mock metadata cache as the oracle. */
function metadataFor(app: App): MetadataOracle {
	return {
		getFileCache: (path) => {
			const file = app.vault.getFileByPath(path);
			if (file === null) return null;
			return app.metadataCache.getFileCache(file);
		},
	};
}

/** A repair vault plus the resolution deps, with a recording edge provider. */
function conflictHarness(
	files: Record<string, string>,
	edgesByPath: Record<string, readonly TypedEdge[]> = {},
): { fixture: RepairVaultFixture; deps: ConflictResolutionDeps; calls: string[] } {
	const fixture = createRepairVault({ files });
	const calls: string[] = [];
	return {
		fixture,
		calls,
		deps: {
			vault: fixture.vault,
			links: resolverFor(fixture.app),
			metadata: metadataFor(fixture.app),
			edges: (path) => {
				calls.push(path);
				return edgesByPath[path] ?? [];
			},
			ids: { id: 'plan-conflict', batchId: 'batch-conflict' },
		},
	};
}

/** The real executor over the fixture vault, with an in-memory journal. */
function executorFor(fixture: RepairVaultFixture): {
	executor: RepairExecutor;
	memento: MemoryMemento;
	history: MemoryHistory;
} {
	const memento = new MemoryMemento();
	const history = new MemoryHistory();
	const executor = new RepairExecutor({
		queue: new SerialQueue(),
		memento,
		history,
		vault: fixture.vault,
		now: () => 42,
	});
	return { executor, memento, history };
}

/** Chooses the top-ranked candidate for a payload. */
function topCandidate(payload: Record<string, unknown>, edges: EdgeProvider): ConflictCandidate {
	const result = candidatesFor(payload, edges);
	if (!result.ok) throw new Error(`no candidates: ${result.error.kind}`);
	const first = result.value[0];
	if (first === undefined) throw new Error('no candidates');
	return first;
}

describe('planConflictResolution', () => {
	it('choosing a winner for a multi-value key rewrites only that token and records the loser', async () => {
		const original = '---\nup: "[[C]]"\n---\n\n# A\n';
		const payload = { note: 'A.md', key: 'up', values: ['[[B]]', '[[C]]'] };
		const { fixture, deps } = conflictHarness(
			{ 'A.md': original },
			{
				'A.md': [
					edge({ source: 'A.md', target: 'B.md', linktext: '[[B]]', provenanceKey: 'up', confidence: 1 }),
					edge({ source: 'A.md', target: 'C.md', linktext: '[[C]]', provenanceKey: 'up', confidence: 0.9 }),
				],
			},
		);
		const winner = topCandidate(payload, deps.edges);
		const planned = await planConflictResolution(payload, { winner }, deps);
		expect(planned.ok).toBe(true);
		if (!planned.ok) return;
		expect(planned.value.steps).toHaveLength(1);
		expect(planned.value.steps.map((step) => step.kind)).toEqual(['frontmatter-value-rewrite']);
		expect(planned.value.steps.map((step) => step.file)).toEqual(['A.md']);
		expect(planned.value.reason.destructive).toBe(true);
		expect(planned.value.reason.explanations).toHaveLength(2);
		expect(() => repairPlanSchema.parse(planned.value)).not.toThrow();

		const { executor } = executorFor(fixture);
		const executed = await executor.execute(planned.value);
		expect(executed.ok).toBe(true);
		expect(fixture.content('A.md')).toBe('---\nup: "[[B]]"\n---\n\n# A\n');
		// Byte preservation outside the rewritten token.
		const prefix = '---\nup: "';
		const suffix = '"\n---\n\n# A\n';
		expect(original.startsWith(prefix)).toBe(true);
		expect(fixture.content('A.md').slice(prefix.length)).toBe(`[[B]]${suffix}`);

		const undone = await executor.undo(planned.value.batchId);
		expect(undone.ok).toBe(true);
		expect(fixture.content('A.md')).toBe(original);
	});

	it('choosing a winner for the up/down contradiction removes the loser direction and keeps the winner', async () => {
		const original = '---\ndown: "[[B]]"\nup: "[[B]]"\n---\n\n# A\n';
		const payload = { note: 'A.md', target: 'B.md', keys: ['down', 'up'] };
		const { fixture, deps } = conflictHarness(
			{ 'A.md': original, 'B.md': '# B\n' },
			{
				'A.md': [
					edge({ source: 'A.md', target: 'B.md', linktext: '[[B]]', provenanceKey: 'up', confidence: 1 }),
					edge({ source: 'A.md', target: 'B.md', linktext: '[[B]]', provenanceKey: 'down', confidence: 0.9 }),
				],
			},
		);
		const winner = topCandidate(payload, deps.edges);
		expect(winner.provenanceKey).toBe('up');
		const planned = await planConflictResolution(payload, { winner }, deps);
		expect(planned.ok).toBe(true);
		if (!planned.ok) return;
		expect(planned.value.steps.map((step) => [step.kind, step.file])).toEqual([
			['frontmatter-link-remove', 'A.md'],
		]);
		expect(planned.value.reason.destructive).toBe(true);

		const { executor } = executorFor(fixture);
		expect((await executor.execute(planned.value)).ok).toBe(true);
		expect(fixture.content('A.md')).toBe('---\nup: "[[B]]"\n---\n\n# A\n');
		expect((await executor.undo(planned.value.batchId)).ok).toBe(true);
		expect(fixture.content('A.md')).toBe(original);
	});

	it('removes a body link when the loser direction is body-provenance', async () => {
		const original = '# A\n\nSee [[B]] and [[C]].\n';
		const payload = { note: 'A.md', target: 'B.md', keys: ['down', 'up'] };
		const { fixture, deps } = conflictHarness(
			{ 'A.md': original, 'B.md': '# B\n', 'C.md': '# C\n' },
			{
				'A.md': [
					edge({ source: 'A.md', target: 'B.md', linktext: '[[B]]', provenanceKey: 'up', provenance: 'body', confidence: 1 }),
					edge({ source: 'A.md', target: 'B.md', linktext: '[[B]]', provenanceKey: 'down', provenance: 'body', confidence: 0.9 }),
				],
			},
		);
		const winner = topCandidate(payload, deps.edges);
		const planned = await planConflictResolution(payload, { winner }, deps);
		expect(planned.ok).toBe(true);
		if (!planned.ok) return;
		expect(planned.value.steps.map((step) => [step.kind, step.file])).toEqual([
			['body-link-remove', 'A.md'],
		]);
		const { executor } = executorFor(fixture);
		expect((await executor.execute(planned.value)).ok).toBe(true);
		expect(fixture.content('A.md')).toBe('# A\n\nSee  and [[C]].\n');
		expect((await executor.undo(planned.value.batchId)).ok).toBe(true);
		expect(fixture.content('A.md')).toBe(original);
	});

	it('drops the loser list item instead of duplicating an already-present winner', async () => {
		const original = '---\nup:\n  - "[[B]]"\n  - "[[C]]"\n---\n\n# A\n';
		const payload = { note: 'A.md', key: 'up', values: ['[[B]]', '[[C]]'] };
		const { fixture, deps } = conflictHarness(
			{ 'A.md': original },
			{
				'A.md': [
					edge({ source: 'A.md', target: 'B.md', linktext: '[[B]]', provenanceKey: 'up', confidence: 1 }),
					edge({ source: 'A.md', target: 'C.md', linktext: '[[C]]', provenanceKey: 'up', confidence: 0.9 }),
				],
			},
		);
		const winner = topCandidate(payload, deps.edges);
		const planned = await planConflictResolution(payload, { winner }, deps);
		expect(planned.ok).toBe(true);
		if (!planned.ok) return;
		const { executor } = executorFor(fixture);
		expect((await executor.execute(planned.value)).ok).toBe(true);
		expect(fixture.content('A.md')).toBe('---\nup:\n  - "[[B]]"\n---\n\n# A\n');
	});

	it('keepBoth produces a zero-step, non-destructive plan', async () => {
		const payload = { note: 'A.md', key: 'up', values: ['[[B]]', '[[C]]'] };
		const { fixture, deps } = conflictHarness(
			{ 'A.md': '---\nup: "[[C]]"\n---\n\n# A\n' },
			{
				'A.md': [
					edge({ source: 'A.md', target: 'B.md', linktext: '[[B]]', provenanceKey: 'up', confidence: 1 }),
					edge({ source: 'A.md', target: 'C.md', linktext: '[[C]]', provenanceKey: 'up', confidence: 0.9 }),
				],
			},
		);
		const winner = topCandidate(payload, deps.edges);
		const planned = await planConflictResolution(payload, { winner, keepBoth: true }, deps);
		expect(planned.ok).toBe(true);
		if (!planned.ok) return;
		expect(planned.value.steps).toEqual([]);
		expect(planned.value.reason.destructive).toBe(false);
		expect(planned.value.reason.interpretation).toBe('keep-both');
		const { executor } = executorFor(fixture);
		expect((await executor.execute(planned.value)).ok).toBe(true);
		expect(fixture.processCalls()).toBe(0);
	});

	it('the gate preselect is optional input: the runner-up can be the winner', async () => {
		const payload = { note: 'A.md', key: 'up', values: ['[[B]]', '[[C]]'] };
		const { fixture, deps } = conflictHarness(
			{ 'A.md': '---\nup:\n  - "[[B]]"\n  - "[[C]]"\n---\n\n# A\n' },
			{
				'A.md': [
					edge({ source: 'A.md', target: 'B.md', linktext: '[[B]]', provenanceKey: 'up', confidence: 1 }),
					edge({ source: 'A.md', target: 'C.md', linktext: '[[C]]', provenanceKey: 'up', confidence: 0.9 }),
				],
			},
		);
		const ranked = candidatesFor(payload, deps.edges);
		expect(ranked.ok).toBe(true);
		if (!ranked.ok) return;
		const runnerUp = ranked.value[1];
		if (runnerUp === undefined) throw new Error('expected a runner-up');
		const planned = await planConflictResolution(payload, { winner: runnerUp }, deps);
		expect(planned.ok).toBe(true);
		if (!planned.ok) return;
		const { executor } = executorFor(fixture);
		expect((await executor.execute(planned.value)).ok).toBe(true);
		expect(fixture.content('A.md')).toBe('---\nup:\n  - "[[C]]"\n---\n\n# A\n');
	});

	it('rejects an unknown payload shape as a typed error, not an empty plan', async () => {
		const { deps } = conflictHarness({});
		const planned = await planConflictResolution(
			{ bogus: true },
			{ winner: candidate('explicit', 1, '[[B]]') },
			deps,
		);
		expect(planned.ok).toBe(false);
		if (planned.ok) return;
		expect(planned.error.kind).toBe('unknown_suggestion');
	});

	it('rejects a winner that is not one of the candidates', async () => {
		const payload = { note: 'A.md', key: 'up', values: ['[[B]]'] };
		const { deps } = conflictHarness({ 'A.md': '---\nup: "[[B]]"\n---\n' });
		const planned = await planConflictResolution(
			payload,
			{ winner: candidate('explicit', 1, '[[Z]]') },
			deps,
		);
		expect(planned.ok).toBe(false);
		if (planned.ok) return;
		expect(planned.error.kind).toBe('pre_state_mismatch');
	});

	it('rejects a loser that is not one of the ranked candidates', async () => {
		const payload = { note: 'A.md', key: 'up', values: ['[[B]]', '[[C]]'] };
		const { deps } = conflictHarness(
			{ 'A.md': '---\nup:\n  - "[[B]]"\n  - "[[C]]"\n---\n' },
			{
				'A.md': [
					edge({ source: 'A.md', target: 'B.md', linktext: '[[B]]', provenanceKey: 'up', confidence: 1 }),
					edge({ source: 'A.md', target: 'C.md', linktext: '[[C]]', provenanceKey: 'up', confidence: 0.9 }),
				],
			},
		);
		const winner = topCandidate(payload, deps.edges);

		const planned = await planConflictResolution(
			payload,
			{ winner, loser: candidate('explicit', 1, '[[Z]]') },
			deps,
		);

		expect(planned.ok).toBe(false);
		if (planned.ok) return;
		expect(planned.error.kind).toBe('pre_state_mismatch');
	});

	it('rejects a loser equal to the winner instead of removing the winner', async () => {
		const payload = { note: 'A.md', key: 'up', values: ['[[B]]', '[[C]]'] };
		const { deps } = conflictHarness(
			{ 'A.md': '---\nup:\n  - "[[B]]"\n  - "[[C]]"\n---\n' },
			{
				'A.md': [
					edge({ source: 'A.md', target: 'B.md', linktext: '[[B]]', provenanceKey: 'up', confidence: 1 }),
					edge({ source: 'A.md', target: 'C.md', linktext: '[[C]]', provenanceKey: 'up', confidence: 0.9 }),
				],
			},
		);
		const winner = topCandidate(payload, deps.edges);

		const planned = await planConflictResolution(payload, { winner, loser: winner }, deps);

		expect(planned.ok).toBe(false);
		if (planned.ok) return;
		expect(planned.error.kind).toBe('pre_state_mismatch');
	});

	it('registers the resolve-conflict planner: without a chosen winner it demands confirmation', async () => {
		const payload = { note: 'A.md', key: 'up', values: ['[[B]]'] };
		const { deps } = conflictHarness(
			{ 'A.md': '---\nup: "[[B]]"\n---\n' },
			{
				'A.md': [
					edge({ source: 'A.md', target: 'B.md', linktext: '[[B]]', provenanceKey: 'up', confidence: 1 }),
				],
			},
		);
		const planned = await planForSuggestion({ kind: 'resolve-conflict', payload }, {}, {
			vault: deps.vault,
			links: deps.links,
			metadata: deps.metadata,
			edges: deps.edges,
		});
		expect(planned.ok).toBe(false);
		if (planned.ok) return;
		expect(planned.error.kind).toBe('confirmation_required');
	});
});

// ---------------------------------------------------------------------------
// Integration provenance: a derived edge can never drive an authored-content repair
// ---------------------------------------------------------------------------

/** The canonical-key integration edge shape the Breadcrumbs adapter emits. */
function integrationEdge(
	fields: Partial<TypedEdge> & Pick<TypedEdge, 'source' | 'linktext'>,
): TypedEdge {
	return edge({ ...fields, provenance: 'integration' });
}

describe('integration provenance safety', () => {
	it('refuses a contradictory-relation plan when the losing candidate is an integration edge', async () => {
		const payload = { note: 'A.md', target: 'B.md', keys: ['down', 'up'] };
		const { deps } = conflictHarness(
			{ 'A.md': '---\ndown: "[[B]]"\nup: "[[B]]"\n---\n\n# A\n', 'B.md': '# B\n' },
			{
				'A.md': [
					integrationEdge({ source: 'A.md', target: 'B.md', linktext: '[[B]]', provenanceKey: 'up', confidence: 1 }),
					edge({ source: 'A.md', target: 'B.md', linktext: '[[B]]', provenanceKey: 'down', confidence: 0.9 }),
				],
			},
		);
		const ranked = candidatesFor(payload, deps.edges);
		if (!ranked.ok) throw new Error('expected candidates');
		const winner = ranked.value.find((entry) => entry.provenanceKey === 'down');
		const loser = ranked.value.find((entry) => entry.provenanceKey === 'up');
		if (winner === undefined || loser === undefined) throw new Error('expected both directions');

		const planned = await planConflictResolution(payload, { winner, loser }, deps);
		expect(planned.ok).toBe(false);
		if (planned.ok) return;
		expect(planned.error.kind).toBe('unknown_suggestion');
		if (planned.error.kind !== 'unknown_suggestion') return;
		expect(planned.error.suggestionKind).toBe('resolve-conflict');
		expect(planned.error.message).toContain('integration');
	});

	it('refuses a contradictory-relation plan when the winning candidate is an integration edge', async () => {
		const payload = { note: 'A.md', target: 'B.md', keys: ['down', 'up'] };
		const { deps } = conflictHarness(
			{ 'A.md': '---\ndown: "[[B]]"\nup: "[[B]]"\n---\n\n# A\n', 'B.md': '# B\n' },
			{
				'A.md': [
					integrationEdge({ source: 'A.md', target: 'B.md', linktext: '[[B]]', provenanceKey: 'up', confidence: 1 }),
					edge({ source: 'A.md', target: 'B.md', linktext: '[[B]]', provenanceKey: 'down', confidence: 0.9 }),
				],
			},
		);
		const ranked = candidatesFor(payload, deps.edges);
		if (!ranked.ok) throw new Error('expected candidates');
		const winner = ranked.value.find((entry) => entry.provenanceKey === 'up');
		const loser = ranked.value.find((entry) => entry.provenanceKey === 'down');
		if (winner === undefined || loser === undefined) throw new Error('expected both directions');

		const planned = await planConflictResolution(payload, { winner, loser }, deps);
		expect(planned.ok).toBe(false);
		if (planned.ok) return;
		expect(planned.error.kind).toBe('unknown_suggestion');
	});

	it('refuses a multi-value plan when either side is an integration edge, while frontmatter sides still plan', async () => {
		const payload = { note: 'A.md', key: 'up', values: ['[[B]]', '[[C]]'] };
		const files = { 'A.md': '---\nup:\n  - "[[B]]"\n  - "[[C]]"\n---\n\n# A\n' };
		const integrationStore: Record<string, readonly TypedEdge[]> = {
			'A.md': [
				integrationEdge({ source: 'A.md', target: 'B.md', linktext: '[[B]]', provenanceKey: 'up', confidence: 1 }),
				edge({ source: 'A.md', target: 'C.md', linktext: '[[C]]', provenanceKey: 'up', confidence: 0.9 }),
			],
		};
		const { deps } = conflictHarness(files, integrationStore);
		const ranked = candidatesFor(payload, deps.edges);
		if (!ranked.ok) throw new Error('expected candidates');
		const integration = ranked.value.find((entry) => entry.provenance === 'integration');
		const authored = ranked.value.find((entry) => entry.provenance !== 'integration');
		if (integration === undefined || authored === undefined) throw new Error('expected both sides');

		for (const choice of [
			{ winner: integration, loser: authored },
			{ winner: authored, loser: integration },
		]) {
			const planned = await planConflictResolution(payload, choice, deps);
			expect(planned.ok).toBe(false);
			if (planned.ok) return;
			expect(planned.error.kind).toBe('unknown_suggestion');
		}

		// Regression: both sides authored keeps the existing rewrite step.
		const authoredStore: Record<string, readonly TypedEdge[]> = {
			'A.md': [
				edge({ source: 'A.md', target: 'B.md', linktext: '[[B]]', provenanceKey: 'up', confidence: 1 }),
				edge({ source: 'A.md', target: 'C.md', linktext: '[[C]]', provenanceKey: 'up', confidence: 0.9 }),
			],
		};
		const regression = conflictHarness(files, authoredStore);
		const authoredRanked = candidatesFor(payload, regression.deps.edges);
		if (!authoredRanked.ok) throw new Error('expected candidates');
		const first = authoredRanked.value[0];
		if (first === undefined) throw new Error('expected a winner');
		const planned = await planConflictResolution(payload, { winner: first }, regression.deps);
		expect(planned.ok).toBe(true);
		if (!planned.ok) return;
		expect(planned.value.steps.map((step) => step.kind)).toEqual(['frontmatter-value-rewrite']);
	});

	it('lists an integration edge under its canonical key and never under an unmapped raw label', () => {
		const canonical = integrationEdge({
			source: 'A.md',
			target: 'B.md',
			linktext: '[[B]]',
			provenanceKey: 'up',
			confidence: 0.7,
		});
		const rawLabel = integrationEdge({
			source: 'A.md',
			target: 'C.md',
			linktext: '[[C]]',
			provenanceKey: 'custom-direction',
			confidence: 0.7,
		});
		const { edges } = providerOf({ 'A.md': [canonical, rawLabel] });

		const listed = candidatesFor({ note: 'A.md', key: 'up', values: ['[[B]]'] }, edges);
		if (!listed.ok) throw new Error('expected candidates');
		expect(listed.value[0]).toMatchObject({ provenance: 'integration', provenanceKey: 'up' });

		for (const key of ['up', 'parent', 'down', 'child']) {
			const result = candidatesFor({ note: 'A.md', key, values: ['[[C]]'] }, edges);
			if (!result.ok) throw new Error('expected candidates');
			const candidate = result.value[0];
			if (candidate === undefined) throw new Error('expected a candidate');
			expect(candidate.provenance).toBe('frontmatter');
			expect(candidate.provenanceKey).toBeUndefined();
			expect(candidate.explanation).toContain('no typed edge');
		}
	});
});


