import { describe, expect, it } from 'vitest';
import type { TypedEdge } from '../../../src/model/graph';
import type { NoteFacts } from '../../../src/model/noteFacts';
import { effectiveConfidence } from '../../../src/core/repair/batch';
import { planForSuggestion, type PlannerDeps } from '../../../src/core/repair/planner';
import type { Suggestion } from '../../../src/core/detection/types';
import { SerialQueue } from '../../../src/infra/serialQueue';
import { RepairExecutor } from '../../../src/core/repair/executor';
import {
	InMemoryMemento,
	SessionHistory,
} from '../../../src/services/repairService';
import { createDetectionContext } from '../../../src/core/detection/context';
import { tagPropagation } from '../../../src/core/detection/detectors/tagPropagation';
import { createGraphView } from '../../../src/core/detection/graphView';
import { applyDelta, createAnalysisState } from '../../../src/workers/analysisCore';
import { createRepairVault } from '../../fixtures/repairVault';

/** One note's facts: merged tags and frontmatter tags are set independently (body vs frontmatter pin). */
function facts(
	path: string,
	mergedTags: readonly string[] = [],
	frontmatterTags: readonly string[] = [],
): NoteFacts {
	return {
		path,
		name: path.replace(/\.md$/, ''),
		folder: '',
		tags: [...mergedTags],
		headings: [],
		frontmatter: {
			multiValueKeys:
				frontmatterTags.length > 0 ? [{ key: 'tags', values: [...frontmatterTags] }] : [],
			scalars: {},
		},
		mtime: 0,
	};
}

/** A resolved `up` hierarchy edge from child to parent. */
function upEdge(child: string, parent: string): TypedEdge {
	return {
		source: child,
		target: parent,
		kind: 'explicit',
		confidence: 1,
		linktext: parent.replace(/\.md$/, ''),
		provenance: 'frontmatter',
		provenanceKey: 'up',
		resolved: true,
	};
}

interface FixtureOptions {
	readonly parent?: string;
	readonly parentFrontmatterTags?: readonly string[];
	readonly parentMergedTags?: readonly string[];
	readonly children?: readonly string[];
	readonly childMergedTags?: Readonly<Record<string, readonly string[]>>;
	/** Children modelled as NOT carrying the tag; every other child carries `chemistry`. */
	readonly missing?: readonly string[];
	readonly threshold?: number;
	readonly exclusions?: readonly string[];
}

/** Planner deps over a parent+children fixture: notes facts plus an up-edge provider. */
function depsFor(options: FixtureOptions = {}): PlannerDeps {
	const parent = options.parent ?? 'P.md';
	const children = options.children ?? ['C1.md', 'C2.md', 'C3.md', 'C4.md', 'C5.md'];
	const notes = new Map<string, NoteFacts>();
	notes.set(
		parent,
		facts(parent, options.parentMergedTags ?? options.parentFrontmatterTags ?? ['chemistry'], options.parentFrontmatterTags ?? ['chemistry']),
	);
	for (const child of children) {
		const merged =
			options.childMergedTags?.[child] ?? (options.missing?.includes(child) ? [] : ['chemistry']);
		notes.set(child, facts(child, merged, merged));
	}
	const childSet = new Set(children);
	return {
		notes,
		edges: (path: string) => (childSet.has(path) ? [upEdge(path, parent)] : []),
		...(options.threshold === undefined ? {} : { tagThreshold: options.threshold }),
		...(options.exclusions === undefined ? {} : { tagExclusions: options.exclusions }),
	};
}

function suggestionFor(payload: Record<string, unknown>): Suggestion {
	return { kind: 'propagate-tags', payload };
}

describe('propagate-tags planner', () => {
	it('proposes frontmatter tags only — a body-only parent hashtag is refused at plan time', async () => {
		const deps = depsFor({ parentFrontmatterTags: [], parentMergedTags: ['chemistry'] });
		const result = await planForSuggestion(
			suggestionFor({ parent: 'P.md', tag: 'chemistry', missingChildren: ['C5.md'], totalChildren: 5 }),
			{},
			deps,
		);
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error.kind).toBe('unknown_suggestion');
		expect(result.error.message).toContain('frontmatter');
	});

	it('plans one tag-insert step per missing child at coverage 0.8 downward only', async () => {
		const deps = depsFor({ missing: ['C5.md'] });
		const result = await planForSuggestion(
			suggestionFor({ parent: 'P.md', tag: 'chemistry', missingChildren: ['C5.md'], totalChildren: 5 }),
			{},
			deps,
		);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value.reason.suggestionKind).toBe('propagate-tags');
		expect(result.value.steps).toEqual([
			{ kind: 'frontmatter-tag-insert', file: 'C5.md', tag: 'chemistry' },
		]);
		// Downward only: no step ever targets the parent.
		expect(result.value.steps.some((step) => step.file === 'P.md')).toBe(false);
	});

	it('refuses below the 0.8 coverage boundary and plans at it (0.79 refuses, 0.80 plans)', async () => {
		const children = Array.from({ length: 100 }, (_, i) => `C${String(i).padStart(3, '0')}.md`);
		const deps = depsFor({ children, missing: children.slice(79) });
		const below = await planForSuggestion(
			suggestionFor({
				parent: 'P.md',
				tag: 'chemistry',
				missingChildren: children.slice(79),
				totalChildren: 100,
			}),
			{},
			deps,
		);
		expect(below.ok).toBe(false);
		if (!below.ok) expect(below.error.message).toContain('0.79');

		const at = await planForSuggestion(
			suggestionFor({
				parent: 'P.md',
				tag: 'chemistry',
				missingChildren: children.slice(80),
				totalChildren: 100,
			}),
			{},
			depsFor({ children, missing: children.slice(80) }),
		);
		expect(at.ok).toBe(true);
		if (at.ok) expect(at.value.steps).toHaveLength(20);
	});

	it('refuses fewer than 2 children even at full coverage', async () => {
		const deps = depsFor({ children: ['C1.md'] });
		const result = await planForSuggestion(
			suggestionFor({ parent: 'P.md', tag: 'chemistry', missingChildren: [], totalChildren: 1 }),
			{},
			deps,
		);
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error.message).toContain('at least 2');
	});

	it('gives no step to a child already carrying the tag (merged facts) and re-derives coverage', async () => {
		const deps = depsFor({ childMergedTags: { 'C1.md': ['chemistry'] }, missing: ['C5.md'] });
		const result = await planForSuggestion(
			suggestionFor({
				parent: 'P.md',
				tag: 'chemistry',
				missingChildren: ['C1.md', 'C5.md'],
				totalChildren: 5,
			}),
			{},
			deps,
		);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value.steps).toEqual([
			{ kind: 'frontmatter-tag-insert', file: 'C5.md', tag: 'chemistry' },
		]);
	});

	it('counts a nested child tag as already carrying the parent tag', async () => {
		const deps = depsFor({ childMergedTags: { 'C5.md': ['chemistry/organic'] }, missing: ['C4.md'] });
		const result = await planForSuggestion(
			suggestionFor({
				parent: 'P.md',
				tag: 'chemistry',
				missingChildren: ['C5.md', 'C4.md'],
				totalChildren: 5,
			}),
			{},
			deps,
		);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value.steps.map((step) => step.file)).toEqual(['C4.md']);
	});

	it('matches exclusions against TAG VALUES by substring — [moc, chemistry] propagates chemistry, never moc', async () => {
		const deps = depsFor({ parentFrontmatterTags: ['moc', 'chemistry'], parentMergedTags: ['moc', 'chemistry'], missing: ['C5.md'] });

		const chemistry = await planForSuggestion(
			suggestionFor({ parent: 'P.md', tag: 'chemistry', missingChildren: ['C5.md'], totalChildren: 5 }),
			{},
			deps,
		);
		expect(chemistry.ok).toBe(true);

		const moc = await planForSuggestion(
			suggestionFor({ parent: 'P.md', tag: 'moc', missingChildren: ['C5.md'], totalChildren: 5 }),
			{},
			deps,
		);
		expect(moc.ok).toBe(false);
		if (!moc.ok) expect(moc.error.message).toContain('excluded');
	});

	it('ignores a MOC in the parent path/name — exclusions never consult it', async () => {
		const deps = depsFor({ parent: 'MOC - chemistry.md', missing: ['C5.md'] });
		const result = await planForSuggestion(
			suggestionFor({
				parent: 'MOC - chemistry.md',
				tag: 'chemistry',
				missingChildren: ['C5.md'],
				totalChildren: 5,
			}),
			{},
			deps,
		);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value.steps).toEqual([
			{ kind: 'frontmatter-tag-insert', file: 'C5.md', tag: 'chemistry' },
		]);
	});

	it('honours injected threshold and exclusions from planner deps', async () => {
		const deps = depsFor({ threshold: 0.6, exclusions: ['draft'], missing: ['C4.md', 'C5.md'] });
		const planned = await planForSuggestion(
			suggestionFor({ parent: 'P.md', tag: 'chemistry', missingChildren: ['C4.md', 'C5.md'], totalChildren: 5 }),
			{},
			deps,
		);
		expect(planned.ok).toBe(true);

		const excluded = await planForSuggestion(
			suggestionFor({ parent: 'P.md', tag: 'chemistry', missingChildren: ['C5.md'], totalChildren: 5 }),
			{},
			depsFor({ threshold: 0.6, exclusions: ['chem'] }),
		);
		expect(excluded.ok).toBe(false);
	});

	it('counts a case-variant child tag as already carrying the parent tag', async () => {
		const deps = depsFor({
			childMergedTags: { 'C1.md': ['Chemistry'] },
			missing: ['C5.md'],
		});
		const result = await planForSuggestion(
			suggestionFor({ parent: 'P.md', tag: 'chemistry', missingChildren: ['C5.md'], totalChildren: 5 }),
			{},
			deps,
		);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value.steps.map((step) => step.file)).toEqual(['C5.md']);
	});

	it('refuses an inflated payload total that disagrees with the real hierarchy children', async () => {
		const deps = depsFor({ missing: ['C5.md'] });
		const result = await planForSuggestion(
			suggestionFor({ parent: 'P.md', tag: 'chemistry', missingChildren: ['C5.md'], totalChildren: 100 }),
			{},
			deps,
		);
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error.message).toContain('disagrees');
	});

	it('refuses an under-listed missing set that hides real missing children', async () => {
		const deps = depsFor({ missing: ['C4.md', 'C5.md'] });
		const result = await planForSuggestion(
			suggestionFor({ parent: 'P.md', tag: 'chemistry', missingChildren: ['C5.md'], totalChildren: 5 }),
			{},
			deps,
		);
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error.message).toContain('disagrees');
	});

	it('refuses a missing child that is not a real hierarchy child', async () => {
		const deps = depsFor();
		const result = await planForSuggestion(
			suggestionFor({ parent: 'P.md', tag: 'chemistry', missingChildren: ['Stranger.md'], totalChildren: 5 }),
			{},
			deps,
		);
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error.message).toContain('not a hierarchy child');
	});

	it('refuses a malformed payload and a missing notes supply instead of throwing', async () => {
		const malformed = await planForSuggestion(
			suggestionFor({ parent: 'P.md', tag: 42 }),
			{},
			depsFor(),
		);
		expect(malformed.ok).toBe(false);

		const noNotes = await planForSuggestion(
			suggestionFor({ parent: 'P.md', tag: 'chemistry', missingChildren: ['C5.md'], totalChildren: 5 }),
		);
		expect(noNotes.ok).toBe(false);
		if (!noNotes.ok) expect(noNotes.error.kind).toBe('unknown_suggestion');
	});

	it('strips a leading # from the payload tag before planning steps', async () => {
		const result = await planForSuggestion(
			suggestionFor({ parent: 'P.md', tag: '#chemistry', missingChildren: ['C5.md'], totalChildren: 5 }),
			{},
			depsFor({ missing: ['C5.md'] }),
		);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value.steps).toEqual([
			{ kind: 'frontmatter-tag-insert', file: 'C5.md', tag: 'chemistry' },
		]);
	});
});

describe('propagate-tags batch gate confidence', () => {
	it('derives effective confidence from the planner coverage ratio, not the finding', () => {
		const suggestion = suggestionFor({
			parent: 'P.md',
			tag: 'chemistry',
			missingChildren: ['C5.md'],
			totalChildren: 5,
		});
		const effective = effectiveConfidence({
			suggestion,
			finding: {
				id: 'f1',
				kind: 'tag-propagation',
				confidence: 0.1,
				notes: ['P.md', 'C5.md'],
				explanation: 'test',
				suggestion,
			},
		});
		expect(effective.value).toBeCloseTo(0.8);
		expect(effective.source).toContain('planner');
		expect(effective.destructive).toBe(false);
	});
});

describe('emitted suggestion consumer proof (B-04-1)', () => {
	it('plans and executes a detector-emitted propagate-tags suggestion end to end', async () => {
		const children = ['C1.md', 'C2.md', 'C3.md', 'C4.md', 'C5.md'];
		const state = createAnalysisState();
		applyDelta(state, {
			upserts: [
				{ path: 'P.md', edges: [] },
				...children.map((child) => ({ path: child, edges: [upEdge(child, 'P.md')] })),
			],
			deletes: [],
		});
		const notes = new Map<string, NoteFacts>([
			['P.md', facts('P.md', ['chemistry'], ['chemistry'])],
			...children.map(
				(child) =>
					[
						child,
						facts(
							child,
							child === 'C5.md' ? [] : ['chemistry'],
							child === 'C5.md' ? [] : ['chemistry'],
						),
					] as const,
			),
		]);
		const findings = tagPropagation.detect(
			createDetectionContext({ graph: createGraphView(state), notes, now: 1 }),
		);
		expect(findings).toHaveLength(1);
		const emitted = findings[0]?.suggestion;
		expect(emitted?.kind).toBe('propagate-tags');
		if (emitted === undefined) return;
		const planned = await planForSuggestion(emitted, {}, depsFor({ missing: ['C5.md'] }));
		expect(planned.ok).toBe(true);
		if (!planned.ok) return;
		expect(planned.value.steps).toEqual([
			{ kind: 'frontmatter-tag-insert', file: 'C5.md', tag: 'chemistry' },
		]);

		const fixture = createRepairVault({
			files: {
				'P.md': '---\ntags:\n  - chemistry\n---\n# P\n',
				...Object.fromEntries(
					children.map((child) => [
						child,
						child === 'C5.md' ? '---\ntags: [hub]\n---\n# C5\n' : '# child\n',
					]),
				),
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
		expect(fixture.content('C5.md')).toBe('---\ntags: [hub, chemistry]\n---\n# C5\n');
		expect(fixture.content('C1.md')).toBe('# child\n');
	});

	it('refuses a detector-emitted body-tag candidate at planner re-validation', async () => {
		const children = ['C1.md', 'C2.md', 'C3.md', 'C4.md', 'C5.md'];
		const state = createAnalysisState();
		applyDelta(state, {
			upserts: [
				{ path: 'P.md', edges: [] },
				...children.map((child) => ({ path: child, edges: [upEdge(child, 'P.md')] })),
			],
			deletes: [],
		});
		const notes = new Map<string, NoteFacts>([
			['P.md', facts('P.md', ['chemistry'], [])],
			...children.map(
				(child) =>
					[
						child,
						facts(
							child,
							child === 'C5.md' ? [] : ['chemistry'],
							child === 'C5.md' ? [] : ['chemistry'],
						),
					] as const,
			),
		]);
		const findings = tagPropagation.detect(
			createDetectionContext({ graph: createGraphView(state), notes, now: 1 }),
		);
		expect(findings).toHaveLength(1);
		const emitted = findings[0]?.suggestion;
		if (emitted === undefined) return;
		const planned = await planForSuggestion(
			emitted,
			{},
			depsFor({ parentFrontmatterTags: [], parentMergedTags: ['chemistry'] }),
		);
		expect(planned.ok).toBe(false);
	});
});

describe('propagate-tags scalar and metadata-oracle supplies', () => {
	/** Parent facts whose frontmatter tags arrive as a scalar under a mixed-case key. */
	function scalarParentFacts(scalarValue: string): NoteFacts {
		return {
			path: 'P.md',
			name: 'P',
			folder: '',
			tags: ['chemistry'],
			headings: [],
			frontmatter: { multiValueKeys: [], scalars: { Tags: scalarValue } },
			mtime: 0,
		};
	}

	/** A metadata oracle over raw cache entries keyed by path. */
	function oracle(caches: Record<string, unknown>) {
		return {
			getFileCache: (path: string) => (caches[path] ?? null) as never,
		};
	}

	it('reads a scalar parent tags value case-insensitively from note facts', async () => {
		const children = ['C1.md', 'C2.md', 'C3.md', 'C4.md', 'C5.md'];
		const notes = new Map<string, NoteFacts>([
			['P.md', scalarParentFacts('chemistry, misc')],
			...children.map(
				(child) => [child, facts(child, child === 'C5.md' ? [] : ['chemistry'])] as const,
			),
		]);
		const planned = await planForSuggestion(
			suggestionFor({ parent: 'P.md', tag: 'chemistry', missingChildren: ['C5.md'], totalChildren: 5 }),
			{},
			{
				notes,
				edges: (path: string) => (children.includes(path) ? [upEdge(path, 'P.md')] : []),
			},
		);
		expect(planned.ok).toBe(true);
	});

	it('falls back to the metadata oracle: array frontmatter tags and body tags merge per note', async () => {
		const children = ['C1.md', 'C2.md', 'C3.md', 'C4.md', 'C5.md'];
		const metadata = oracle({
			'P.md': { frontmatter: { tags: ['chemistry'] }, tags: [] },
			'C1.md': { frontmatter: {}, tags: [{ tag: '#chemistry' }] },
			'C2.md': { frontmatter: { tags: 'chemistry' }, tags: [] },
			'C3.md': { frontmatter: { tags: ['chemistry'] }, tags: [] },
			'C4.md': { frontmatter: {}, tags: [{ tag: 'chemistry' }] },
			'C5.md': { frontmatter: {}, tags: [{ tag: 'unrelated' }] },
		});
		const edges = (path: string) => (children.includes(path) ? [upEdge(path, 'P.md')] : []);
		const planned = await planForSuggestion(
			suggestionFor({ parent: 'P.md', tag: 'chemistry', missingChildren: ['C5.md'], totalChildren: 5 }),
			{},
			{ metadata, edges },
		);
		expect(planned.ok).toBe(true);
	});

	it('reads a scalar frontmatter tags string from the oracle', async () => {
		const children = ['C1.md', 'C2.md', 'C3.md', 'C4.md', 'C5.md'];
		const metadata = oracle({
			'P.md': { frontmatter: { tags: 'chemistry misc' }, tags: [] },
			...Object.fromEntries(
				children.map((child) => [
					child,
					{ frontmatter: {}, tags: [{ tag: child === 'C5.md' ? 'unrelated' : 'chemistry' }] },
				]),
			),
		});
		const edges = (path: string) => (children.includes(path) ? [upEdge(path, 'P.md')] : []);
		const planned = await planForSuggestion(
			suggestionFor({ parent: 'P.md', tag: 'chemistry', missingChildren: ['C5.md'], totalChildren: 5 }),
			{},
			{ metadata, edges },
		);
		expect(planned.ok).toBe(true);
	});
});
