import { describe, expect, it } from 'vitest';
import { DEFAULT_ANALYSIS_CONSTANTS, type AnalysisConstants } from '../../../src/core/analysis/constants';
import { suggestMocs, type MocSuggestion } from '../../../src/core/analysis/moc';
import type { RankingLookup } from '../../../src/core/analysis/ranking';
import { detectCommunities } from '../../../src/core/detection/communities';
import { createGraphView, type GraphView } from '../../../src/core/detection/graphView';
import type { TypedEdge } from '../../../src/model/graph';
import type { NoteFacts } from '../../../src/model/noteFacts';
import { applyDelta, createAnalysisState } from '../../../src/workers/analysisCore';

/**
 * moc.test.ts - the bridge from the Louvain partition to MOC-creation data:
 * one HTR-ranked, titled, capped suggestion per community of 5+ members, as
 * plain data with no vault write.
 */

/** An adapter-shaped resolved note edge with every field defaulted. */
function edge(source: string, target: string): TypedEdge {
	return {
		source,
		target,
		kind: 'explicit',
		confidence: 1,
		linktext: target.replace(/\.md$/, ''),
		provenance: 'body',
		resolved: true,
	};
}

/** Indexes edges into a fresh AnalysisState in the given order and returns the note-only view. */
function viewOf(edges: readonly TypedEdge[]): GraphView {
	const bySource = new Map<string, TypedEdge[]>();
	const register = (path: string): void => {
		if (!bySource.has(path)) bySource.set(path, []);
	};
	for (const record of edges) {
		register(record.source);
		if (record.target !== null) register(record.target);
		bySource.get(record.source)?.push(record);
	}
	const state = createAnalysisState();
	applyDelta(state, {
		upserts: [...bySource].map(([path, list]) => ({ path, edges: list })),
		deletes: [],
	});
	return createGraphView(state);
}

/** NoteFacts entries where only the folder matters to MOC titling. */
function notesOf(entries: readonly (readonly [string, string])[]): Map<string, NoteFacts> {
	return new Map(
		entries.map(([path, folder]) => [
			path,
			{
				path,
				name: path.replace(/\.md$/, ''),
				folder,
				tags: [],
				headings: [],
				frontmatter: { multiValueKeys: [], scalars: {} },
				mtime: 0,
			},
		]),
	);
}

/** A lookup whose components default to zero, overridden per test. */
function lookup(overrides: Partial<RankingLookup> = {}): RankingLookup {
	return {
		folderDepthScore: () => 0,
		centralityScore: () => 0,
		...overrides,
	};
}

/** A complete undirected clique over `prefix0.md` .. `prefix{size-1}.md`. */
function clique(prefix: string, size: number): TypedEdge[] {
	const edges: TypedEdge[] = [];
	for (let i = 0; i < size; i++) {
		for (let j = i + 1; j < size; j++) edges.push(edge(`${prefix}${i}.md`, `${prefix}${j}.md`));
	}
	return edges;
}

/** The five notes of the manual-partition tests. */
const FIVE = ['a.md', 'b.md', 'c.md', 'd.md', 'e.md'] as const;

/** One partition holding all five notes in community 0. */
function oneCommunity(): Map<string, number> {
	return new Map(FIVE.map((path) => [path, 0]));
}

/** Runs suggestMocs over an explicit partition - the graph supplies only the link evidence. */
function runWith(
	edges: readonly TypedEdge[],
	notes: ReadonlyMap<string, NoteFacts>,
	communities: ReadonlyMap<string, number>,
	overrides: { constants?: AnalysisConstants; lookup?: RankingLookup } = {},
): MocSuggestion[] {
	return suggestMocs({
		graph: viewOf(edges),
		notes,
		communities,
		lookup: overrides.lookup ?? lookup(),
		constants: overrides.constants ?? DEFAULT_ANALYSIS_CONSTANTS,
	});
}

/** Runs suggestMocs over a graph and its detected canonical partition. */
function run(
	edges: readonly TypedEdge[],
	notes: ReadonlyMap<string, NoteFacts>,
	overrides: { constants?: AnalysisConstants; lookup?: RankingLookup } = {},
): MocSuggestion[] {
	return runWith(edges, notes, detectCommunities(viewOf(edges)), overrides);
}

describe('suggestMocs', () => {
	it('yields one suggestion per qualifying community', () => {
		const edges = [...clique('a', 6), ...clique('b', 6)];
		const notes = notesOf([
			...Array.from({ length: 6 }, (_, i) => [`a${i}.md`, 'alpha'] as const),
			...Array.from({ length: 6 }, (_, i) => [`b${i}.md`, 'beta'] as const),
		]);
		const suggestions = run(edges, notes);
		expect(suggestions).toHaveLength(2);
		expect(suggestions.map((item) => item.community)).toEqual([0, 1]);
		expect(suggestions.map((item) => item.totalMembers)).toEqual([6, 6]);
		expect(suggestions.map((item) => item.members.length)).toEqual([6, 6]);
		expect(suggestions.map((item) => item.suggestedTitle)).toEqual(['MOC - alpha', 'MOC - beta']);
	});

	it('keeps only communities of at least five members', () => {
		const edges = [...clique('a', 4), ...clique('b', 5)];
		const notes = notesOf([
			...Array.from({ length: 4 }, (_, i) => [`a${i}.md`, ''] as const),
			...Array.from({ length: 5 }, (_, i) => [`b${i}.md`, ''] as const),
		]);
		const suggestions = run(edges, notes);
		expect(suggestions).toHaveLength(1);
		expect(suggestions[0]!.totalMembers).toBe(5);
		// Canonical labels: the 4-member group is 0 (smallest path), so the kept one is 1.
		expect(suggestions[0]!.community).toBe(1);
	});

	it('orders members by rank and breaks ties by path', () => {
		const notes = notesOf(Array.from({ length: 6 }, (_, i) => [`a${i}.md`, ''] as const));
		const [suggestion] = run(clique('a', 6), notes);
		expect(suggestion!.members).toEqual(['a0.md', 'a1.md', 'a2.md', 'a3.md', 'a4.md', 'a5.md']);
	});

	it('ranks members by intra-community link density through the HTR helper', () => {
		const edges = [
			edge('hub.md', 'leaf1.md'),
			edge('hub.md', 'leaf2.md'),
			edge('hub.md', 'leaf3.md'),
			edge('hub.md', 'leaf4.md'),
		];
		const paths = ['hub.md', 'leaf1.md', 'leaf2.md', 'leaf3.md', 'leaf4.md'];
		const communities = new Map(paths.map((path) => [path, 0]));
		const [suggestion] = runWith(edges, notesOf(paths.map((path) => [path, ''] as const)), communities);
		expect(suggestion!.members[0]).toBe('hub.md');
		// hub: 4/4 = 1 -> 0.5; each leaf: 1/4 = 0.25 -> 0.125; mean = (0.5 + 0.5) / 5 = 0.2
		expect(suggestion!.score).toBe(0.2);
	});

	it('counts each intra-community link once, in either direction', () => {
		const ring = [
			edge('a.md', 'b.md'),
			edge('b.md', 'c.md'),
			edge('c.md', 'd.md'),
			edge('d.md', 'e.md'),
			edge('e.md', 'a.md'),
		];
		const [suggestion] = runWith(ring, notesOf(FIVE.map((path) => [path, ''] as const)), oneCommunity());
		// Every member has two distinct neighbours (one out, one in): 2/4 = 0.5 -> 0.25 HTR each.
		expect(suggestion!.score).toBe(0.25);
	});

	it('titles each MOC from the most common folder', () => {
		const communities = oneCommunity();
		const mixed = notesOf([
			['a.md', 'projects'],
			['b.md', 'projects'],
			['c.md', 'ideas'],
			['d.md', 'ideas'],
			['e.md', 'ideas'],
		]);
		expect(runWith([], mixed, communities)[0]!.suggestedTitle).toBe('MOC - ideas');
	});

	it('sanitizes a nested folder into a filename-safe title', () => {
		const communities = oneCommunity();
		const nested = notesOf([
			['a.md', 'projects/sub'],
			['b.md', 'projects/sub'],
			['c.md', 'projects/sub'],
			['d.md', 'ideas'],
			['e.md', 'ideas'],
		]);
		// The title is the note name Phase 08 creates: '/' is a path separator,
		// never part of a filename. The folder still decides the grouping.
		expect(runWith([], nested, communities)[0]!.suggestedTitle).toBe('MOC - projects-sub');
	});

	it('breaks a folder tie by code units and falls back to root', () => {
		const communities = oneCommunity();
		const tied = notesOf([
			['a.md', 'zeta'],
			['b.md', 'zeta'],
			['c.md', 'alpha'],
			['d.md', 'alpha'],
			['e.md', 'beta'],
		]);
		expect(runWith([], tied, communities)[0]!.suggestedTitle).toBe('MOC - alpha');
		const rootless = notesOf(FIVE.map((path) => [path, ''] as const));
		expect(runWith([], rootless, communities)[0]!.suggestedTitle).toBe('MOC - root');
		// A member absent from the notes map counts as root.
		const partial = notesOf([
			['a.md', 'x'],
			['b.md', 'x'],
		]);
		expect(runWith([], partial, communities)[0]!.suggestedTitle).toBe('MOC - root');
	});

	it('caps members by rank and keeps the full size', () => {
		const edges = [
			edge('hub.md', 'leaf1.md'),
			edge('hub.md', 'leaf2.md'),
			edge('hub.md', 'leaf3.md'),
			edge('hub.md', 'leaf4.md'),
		];
		const paths = ['hub.md', 'leaf1.md', 'leaf2.md', 'leaf3.md', 'leaf4.md'];
		const communities = new Map(paths.map((path) => [path, 0]));
		const [suggestion] = runWith(edges, notesOf(paths.map((path) => [path, ''] as const)), communities, {
			constants: { ...DEFAULT_ANALYSIS_CONSTANTS, mocMemberCap: 2 },
		});
		expect(suggestion!.members).toHaveLength(2);
		expect(suggestion!.totalMembers).toBe(5);
		expect(suggestion!.members[0]).toBe('hub.md');
	});

	it('is identical under reversed insertion order', () => {
		const edges = [...clique('a', 6), ...clique('b', 6)];
		const notes = notesOf([
			...Array.from({ length: 6 }, (_, i) => [`a${i}.md`, 'alpha'] as const),
			...Array.from({ length: 6 }, (_, i) => [`b${i}.md`, 'beta'] as const),
		]);
		const forward = run(edges, notes);
		const backward = run([...edges].reverse(), notes);
		expect(backward).toEqual(forward);
	});

	it('carries a create-moc payload that mirrors the record', () => {
		const notes = notesOf(Array.from({ length: 5 }, (_, i) => [`a${i}.md`, ''] as const));
		const [suggestion] = run(clique('a', 5), notes);
		expect(suggestion!.suggestion.kind).toBe('create-moc');
		expect(suggestion!.suggestion.payload).toEqual({
			community: suggestion!.community,
			title: suggestion!.suggestedTitle,
			members: suggestion!.members,
		});
	});
});
