import { describe, expect, it, vi } from 'vitest';
import { SerialQueue } from '../../../src/infra/serialQueue';
import { compareCodeUnits } from '../../../src/core/detection/id';
import type { Suggestion, SuggestionKind } from '../../../src/core/detection/types';
import { createDetectionContext } from '../../../src/core/detection/context';
import { orphans } from '../../../src/core/detection/detectors/orphans';
import { createGraphView } from '../../../src/core/detection/graphView';
import { RepairExecutor } from '../../../src/core/repair/executor';
import {
	REPAIR_PLANNERS,
	linktextForPath,
	planForSuggestion,
	type PlannerDeps,
} from '../../../src/core/repair/planner';
import { nextRepairId, repairPlanSchema } from '../../../src/core/repair/repairPlan';
import { InMemoryMemento, SessionHistory } from '../../../src/services/repairService';
import type { TypedEdge } from '../../../src/model/graph';
import type { NoteFacts } from '../../../src/model/noteFacts';
import { applyDelta, createAnalysisState } from '../../../src/workers/analysisCore';
import { createRepairVault } from '../../fixtures/repairVault';

/** One valid suggestion per registered kind; a later kind adds its sample here. */
const SAMPLES: Partial<Record<SuggestionKind, Suggestion>> = {
	'add-reciprocal': { kind: 'add-reciprocal', payload: { from: 'notes/A.md', to: 'notes/B.md' } },
	// With no exists probe the title is assumed free (the executor re-checks).
	'create-moc': {
		kind: 'create-moc',
		payload: { community: 1, title: 'MOC - Notes', members: ['notes/A.md'] },
	},
	'add-outgoing-links': {
		kind: 'add-outgoing-links',
		payload: { note: 'notes/A.md', inboundSample: ['notes/B.md'] },
	},
	'strengthen-bridge': {
		kind: 'strengthen-bridge',
		payload: { note: 'notes/A.md', target: 'notes/B.md', communities: [1, 2] },
	},
};

/**
 * Registered kinds with no sample here, and why. Each is exercised by its own
 * suite; the loop below asserts this table, so a future kind cannot be skipped
 * silently by a missing sample.
 */
const UNSAMPLED: Partial<Record<SuggestionKind, string>> = {
	'triple-relink': 'needs vault, links and metadata dependencies; covered by tripleRelink.test.ts',
	'resolve-conflict': 'needs an edge provider and a chosen winner; covered by conflict.test.ts',
	'propagate-tags': 'needs notes facts and an edge provider; covered by tagPropagation.test.ts',
	'reconnect-orphan': 'needs a notes/communities/centrality snapshot; covered by the reconnect suite below',
};

describe('planForSuggestion', () => {
	it('turns an add-reciprocal suggestion into one append-link step', async () => {
		const result = await planForSuggestion({
			kind: 'add-reciprocal',
			payload: { from: 'A.md', to: 'B.md' },
		});

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value.reason.suggestionKind).toBe('add-reciprocal');
		expect(result.value.steps).toEqual([
			{ kind: 'append-link', file: 'A.md', linktext: 'B' },
		]);
	});

	it('honours injected ids so tests and history entries are deterministic', async () => {
		const result = await planForSuggestion(
			{ kind: 'add-reciprocal', payload: { from: 'A.md', to: 'B.md' } },
			{ id: 'plan-fixed', batchId: 'batch-fixed' },
		);

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value).toMatchObject({ id: 'plan-fixed', batchId: 'batch-fixed' });
	});

	it('rejects an unknown suggestion kind with a typed error', async () => {
		const result = await planForSuggestion({ kind: 'split-moc', payload: {} });

		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error).toMatchObject({
			kind: 'unknown_suggestion',
			suggestionKind: 'split-moc',
		});
	});

	it('rejects a malformed payload instead of throwing', async () => {
		const result = await planForSuggestion({ kind: 'add-reciprocal', payload: { from: 42 } });

		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error.kind).toBe('unknown_suggestion');
	});

	it('rejects a triple-relink suggestion when its dependencies are not provided', async () => {
		const result = await planForSuggestion({
			kind: 'triple-relink',
			payload: { source: 'A.md', middle: 'B.md', target: 'C.md' },
		});

		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error.kind).toBe('unknown_suggestion');
	});
});

describe('REPAIR_PLANNERS', () => {
	it('registers each kind exactly once and is frozen', () => {
		const kinds = REPAIR_PLANNERS.map((planner) => planner.kind);
		expect(new Set(kinds).size).toBe(kinds.length);
		expect(Object.isFrozen(REPAIR_PLANNERS)).toBe(true);
	});

	it('returns a schema-valid plan with code-unit-ordered steps for every registered kind', async () => {
		// Every registered kind is either sampled or explicitly unsampled with a reason,
		// and the table holds no stale entry - the two sets must agree exactly.
		expect(Object.keys(UNSAMPLED).sort()).toEqual(
			REPAIR_PLANNERS.map((planner) => planner.kind)
				.filter((kind) => SAMPLES[kind] === undefined)
				.sort(),
		);
		for (const planner of REPAIR_PLANNERS) {
			const sample = SAMPLES[planner.kind];
			if (sample === undefined) {
				expect(UNSAMPLED[planner.kind], planner.kind).toBeDefined();
				continue;
			}
			const result = await planForSuggestion(sample);
			expect(result.ok).toBe(true);
			if (!result.ok) continue;
			expect(repairPlanSchema.safeParse(result.value).success).toBe(true);
			const files = result.value.steps.map((step) => step.file);
			expect(files).toEqual([...files].sort(compareCodeUnits));
		}
	});
});

/** One note's facts for reconnect fixtures: tags and folder drive the HTR inputs. */
function noteFacts(
	path: string,
	tags: readonly string[],
	folder: string,
): NoteFacts {
	return {
		path,
		name: path.replace(/\.md$/, '').split('/').pop() ?? path,
		folder,
		tags: [...tags],
		headings: [],
		frontmatter: { multiValueKeys: [], scalars: {} },
		mtime: 0,
	};
}

/**
 * The strong-match fixture: the context note shares both tags, the folder
 * depth and the maximum centrality with the orphan, so its HTR score is 1.00.
 */
function strongDeps(): PlannerDeps {
	const notes = new Map<string, NoteFacts>([
		['Orphan.md', noteFacts('Orphan.md', ['chemistry', 'organic'], 'notes/sub')],
		['notes/sub/Context.md', noteFacts('notes/sub/Context.md', ['chemistry', 'organic'], 'notes/sub')],
		['Other.md', noteFacts('Other.md', ['chemistry'], '')],
	]);
	return {
		notes,
		communities: new Map([
			['Orphan.md', 7],
			['notes/sub/Context.md', 7],
			['Other.md', 3],
		]),
		centrality: new Map([
			['Orphan.md', 0],
			['notes/sub/Context.md', 10],
			['Other.md', 1],
		]),
	};
}

const RECONNECT_ORPHAN: Suggestion = {
	kind: 'reconnect-orphan',
	payload: { note: 'Orphan.md' },
};

describe('reconnect-orphan planner', () => {
	it('appends one managed link from the orphan to the top-1 context note with factor explanations', async () => {
		const result = await planForSuggestion(
			RECONNECT_ORPHAN,
			{ id: 'plan-reconnect', batchId: 'batch-reconnect' },
			strongDeps(),
		);

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value.reason.suggestionKind).toBe('reconnect-orphan');
		expect(result.value.steps).toEqual([
			{ kind: 'append-link', file: 'Orphan.md', linktext: 'notes/sub/Context' },
		]);
		const explanation = (result.value.reason.explanations ?? []).join('\n');
		expect(explanation).toContain('notes/sub/Context.md');
		expect(explanation).toContain('score 1.00');
		expect(explanation).toContain('tag overlap 2');
		expect(explanation).toContain('community match yes');
		expect(explanation).toContain('folder score 1.00');
		expect(explanation).toContain('centrality score 1.00');
	});

	it('skips typed below the score threshold - never a forced link, never the detector 1.0', async () => {
		const deps: PlannerDeps = {
			notes: new Map([
				['Orphan.md', noteFacts('Orphan.md', ['x'], '')],
				['A.md', noteFacts('A.md', ['y'], '')],
			]),
			communities: new Map([
				['Orphan.md', 1],
				['A.md', 2],
			]),
			centrality: new Map([
				['Orphan.md', 0],
				['A.md', 0],
			]),
		};
		const result = await planForSuggestion(RECONNECT_ORPHAN, {}, deps);

		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error.kind).toBe('unknown_suggestion');
		if (result.error.kind !== 'unknown_suggestion') return;
		expect(result.error.message).toContain('score 0.00');
		expect(result.error.message).toContain('threshold 0.80');
		expect(result.error.message).toContain('A.md');
	});

	it('skips typed when the margin over the runner-up is below 0.2 despite a passing score', async () => {
		const deps: PlannerDeps = {
			notes: new Map([
				['Orphan.md', noteFacts('Orphan.md', ['chem'], 'deep/nested')],
				['deep/nested/Top.md', noteFacts('deep/nested/Top.md', ['chem'], 'deep/nested')],
				['deep/nested/Runner.md', noteFacts('deep/nested/Runner.md', ['chem'], 'deep/nested')],
			]),
			communities: new Map([
				['Orphan.md', 5],
				['deep/nested/Top.md', 5],
				['deep/nested/Runner.md', 5],
			]),
			centrality: new Map([
				['Orphan.md', 0],
				['deep/nested/Top.md', 100],
				['deep/nested/Runner.md', 90],
			]),
		};
		const result = await planForSuggestion(RECONNECT_ORPHAN, {}, deps);

		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error.kind).toBe('unknown_suggestion');
		if (result.error.kind !== 'unknown_suggestion') return;
		expect(result.error.message).toContain('margin 0.03');
		expect(result.error.message).toContain('deep/nested/Top.md');
	});

	it('breaks score ties by path ascending, identically under shuffled input order', async () => {
		const facts = (path: string): NoteFacts =>
			noteFacts(path, ['chem'], 'deep/nested');
		const tied = (order: readonly string[]): PlannerDeps => ({
			notes: new Map(order.map((path) => [path, facts(path)] as const)),
			communities: new Map(order.map((path) => [path, 5] as const)),
			centrality: new Map([
				['deep/B-top.md', 100],
				['deep/A-top.md', 100],
				['Orphan.md', 0],
			]),
		});
		const forward = ['Orphan.md', 'deep/A-top.md', 'deep/B-top.md'];
		const shuffled = ['deep/B-top.md', 'Orphan.md', 'deep/A-top.md'];
		for (const deps of [tied(forward), tied(shuffled)]) {
			const result = await planForSuggestion(RECONNECT_ORPHAN, {}, deps);
			expect(result.ok).toBe(false);
			if (result.ok) continue;
			if (result.error.kind !== 'unknown_suggestion') continue;
			// Equal scores: code-unit path order names A-top the top candidate.
			expect(result.error.message).toContain('deep/A-top.md');
		}
	});

	it('is a pure function of injected inputs: shuffled maps produce the identical plan', async () => {
		const base = strongDeps();
		const reversed = <V>(map: ReadonlyMap<string, V>): Map<string, V> =>
			new Map([...map.entries()].reverse());
		const shuffledDeps: PlannerDeps = {
			notes: reversed(base.notes ?? new Map()),
			communities: reversed(base.communities ?? new Map()),
			centrality: reversed(base.centrality ?? new Map()),
		};
		const ids = { id: 'plan-shuffle', batchId: 'batch-shuffle' };
		const first = await planForSuggestion(RECONNECT_ORPHAN, ids, strongDeps());
		const second = await planForSuggestion(RECONNECT_ORPHAN, ids, shuffledDeps);

		expect(first.ok).toBe(true);
		expect(second.ok).toBe(true);
		expect(second).toEqual(first);
	});

	it('rejects typed when any planner dependency is missing (deps-guard shape)', async () => {
		const bare = await planForSuggestion(RECONNECT_ORPHAN, {}, {});
		expect(bare.ok).toBe(false);
		if (!bare.ok) {
			expect(bare.error.kind).toBe('unknown_suggestion');
			if (bare.error.kind === 'unknown_suggestion') {
				expect(bare.error.message).toContain('communities');
			}
		}
		const partial = await planForSuggestion(RECONNECT_ORPHAN, {}, {
			notes: strongDeps().notes,
			communities: strongDeps().communities,
		});
		expect(partial.ok).toBe(false);
		if (!partial.ok) {
			expect(partial.error.kind).toBe('unknown_suggestion');
			if (partial.error.kind === 'unknown_suggestion') {
				expect(partial.error.message).toContain('centrality');
			}
		}
	});

	it('rejects a malformed payload with a typed error instead of throwing', async () => {
		const result = await planForSuggestion(
			{ kind: 'reconnect-orphan', payload: { note: 42 } },
			{},
			strongDeps(),
		);
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error.kind).toBe('unknown_suggestion');
	});

	it('executes through the real executor and the orphan clears on re-detection', async () => {
		const edge = (source: string, target: string): TypedEdge => ({
			source,
			target,
			kind: 'explicit',
			confidence: 1,
			linktext: target.replace(/\.md$/, ''),
			provenance: 'body',
			resolved: true,
		});
		const state = createAnalysisState();
		applyDelta(state, {
			upserts: [
				{ path: 'Orphan.md', edges: [] },
				{ path: 'notes/sub/Context.md', edges: [edge('notes/sub/Context.md', 'Other.md')] },
				{ path: 'Other.md', edges: [] },
			],
			deletes: [],
		});
		const context = createDetectionContext({
			graph: createGraphView(state),
			notes: strongDeps().notes,
			now: 1,
		});
		const findings = orphans.detect(context);
		const emitted = findings.find((finding) => finding.notes.includes('Orphan.md'))?.suggestion;
		expect(emitted?.kind).toBe('reconnect-orphan');
		if (emitted === undefined) return;

		const planned = await planForSuggestion(
			emitted,
			{ id: 'plan-reconnect-e2e', batchId: 'batch-reconnect-e2e' },
			strongDeps(),
		);
		expect(planned.ok).toBe(true);
		if (!planned.ok) return;

		const fixture = createRepairVault({
			files: {
				'Orphan.md': '# Orphan\n',
				'notes/sub/Context.md': '# Context\n\nSee [[Other]].\n',
				'Other.md': '# Other\n',
			},
		});
		const executor = new RepairExecutor({
			queue: new SerialQueue(),
			memento: new InMemoryMemento(),
			history: new SessionHistory(),
			vault: fixture.vault,
			now: () => 42,
		});
		const executed = await executor.execute(planned.value);
		expect(executed.ok).toBe(true);
		expect(fixture.content('Orphan.md')).toContain('[[notes/sub/Context]]');

		// Re-detection over the post-repair graph: the managed link resolves, so
		// the orphan finding is gone.
		applyDelta(state, {
			upserts: [
				{ path: 'Orphan.md', edges: [edge('Orphan.md', 'notes/sub/Context.md')] },
			],
			deletes: [],
		});
		const after = orphans.detect(
			createDetectionContext({ graph: createGraphView(state), notes: strongDeps().notes, now: 2 }),
		);
		expect(after.some((finding) => finding.notes.includes('Orphan.md'))).toBe(false);
	});
});

describe('nextRepairId', () => {
	it('stays unique across a simulated session restart, when the counter resets', async () => {
		vi.useFakeTimers();
		try {
			vi.setSystemTime(1_000);
			vi.resetModules();
			const firstSession = await import('../../../src/core/repair/repairPlan');
			const first = firstSession.nextRepairId('batch');

			// A restart: fresh module state (counter back to zero), later wall clock.
			vi.setSystemTime(2_000);
			vi.resetModules();
			const secondSession = await import('../../../src/core/repair/repairPlan');
			const second = secondSession.nextRepairId('batch');

			expect(first).not.toBe(second);
			expect(nextRepairId('batch')).toBeTypeOf('string');
		} finally {
			vi.useRealTimers();
		}
	});
});

describe('linktextForPath', () => {
	it('drops the markdown extension and a leading ./ but keeps folders', () => {
		expect(linktextForPath('./notes/B.md')).toBe('notes/B');
		expect(linktextForPath('B')).toBe('B');
	});
});

describe('add-outgoing-links planner', () => {
	it('refuses when no inbound sample names a distinct target', async () => {
		const result = await planForSuggestion({
			kind: 'add-outgoing-links',
			payload: { note: 'notes/A.md', inboundSample: ['notes/A.md', '  '] },
		});
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error.message).toContain('no distinct target note');
	});
});

describe('strengthen-bridge planner', () => {
	const communities = new Map([
		['notes/A.md', 1],
		['notes/C.md', 2],
		['notes/B.md', 2],
	]);

	it('refuses a payload with no source note', async () => {
		const result = await planForSuggestion({ kind: 'strengthen-bridge', payload: {} });
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error.message).toContain('lacks a note/bridgeNote');
	});

	it('takes the first non-empty inbound sample when no target field is present', async () => {
		const result = await planForSuggestion(
			{ kind: 'strengthen-bridge', payload: { note: 'notes/A.md', inboundSample: ['', 'notes/D.md'] } },
			{},
		);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value.steps[0]).toMatchObject({ file: 'notes/A.md', linktext: 'notes/D' });
	});

	it('resolves the target from the paired community, code-unit first, when the payload names none', async () => {
		const result = await planForSuggestion(
			{ kind: 'strengthen-bridge', payload: { note: 'notes/A.md', communities: [1, 2] } },
			{},
			{ communities },
		);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		// notes/B.md and notes/C.md share community 2; the code-unit smaller wins.
		expect(result.value.steps[0]).toMatchObject({ file: 'notes/A.md', linktext: 'notes/B' });
	});

	it('falls back to the first listed community when every entry is the source community', async () => {
		const result = await planForSuggestion(
			{ kind: 'strengthen-bridge', payload: { note: 'notes/A.md', communities: [1] } },
			{},
			{ communities },
		);
		expect(result.ok).toBe(false);
	});
});
