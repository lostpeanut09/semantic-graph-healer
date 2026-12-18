import { describe, expect, it, vi } from 'vitest';
import {
	CROSS_THEMATIC_THRESHOLD,
	buildSemanticSuggestionsService,
	type SemanticSuggestionsDeps,
} from '../../src/ai/semanticSuggestions';
import { EmbeddingCache } from '../../src/ai/embeddingCache';
import {
	DisabledAiPort,
	errAi,
	okAi,
	type AiCapabilities,
	type AiProviderPort,
	type System1Decision,
	type System1Request,
} from '../../src/ai/port';
import { planForSuggestion } from '../../src/core/repair/planner';
import type { AnalysisReport } from '../../src/core/analysis/types';
import type { TopologicalMetricRecord } from '../../src/core/detection/types';
import type { NoteFacts } from '../../src/model/noteFacts';

/**
 * Anchored proximity + cross-thematic suggestions: candidates come only from
 * hub anchors, the active note's community and its folder (capped), vectors
 * are embedded cache-first through a stub port (zero network), and every
 * result maps onto the existing suggestion kinds - no new DetectorId,
 * SuggestionKind or edge kind.
 */

class StubEmbedPort implements AiProviderPort {
	readonly modelId = 'stub-model';
	embedCalls: string[][] = [];
	failEmbed = false;
	hangEmbed = false;

	constructor(private readonly vectors: ReadonlyMap<string, readonly number[]>) {}

	async capabilities(): Promise<AiCapabilities> {
		return { embed: true, chat: false, decide: false, models: ['stub-model'] };
	}

	async embed(texts: readonly string[]) {
		this.embedCalls.push([...texts]);
		if (this.hangEmbed) return new Promise<never>(() => undefined);
		if (this.failEmbed) return errAi({ kind: 'transport', message: 'down' });
		return okAi(texts.map((text) => Float32Array.from(this.vectors.get(text) ?? [0, 1])));
	}

	async chat() {
		return errAi({ kind: 'unavailable', reason: 'stub has no chat' });
	}

	async decide(_req: System1Request) {
		return okAi(null as System1Decision | null);
	}
}

function factsFor(
	path: string,
	headings: readonly string[],
	folder: string,
): NoteFacts {
	const name = path.split('/').pop()?.replace(/\.md$/, '') ?? path;
	return {
		path,
		name,
		folder,
		tags: [],
		headings,
		frontmatter: { multiValueKeys: [], scalars: {} },
		mtime: 0,
	};
}

function metric(
	path: string,
	extra: Partial<TopologicalMetricRecord> = {},
): TopologicalMetricRecord {
	return { path, inDegree: 0, outDegree: 0, degree: 0, community: null, ...extra };
}

function reportOf(
	metrics: readonly TopologicalMetricRecord[],
	centrality: AnalysisReport['centrality'] = [],
): AnalysisReport {
	return {
		summary: {
			notes: metrics.length,
			edges: 0,
			density: 0,
			densityBand: 'typical',
			authorityCount: 0,
			pageRankMethod: 'degree-fallback',
			betweennessMethod: 'exact',
			clusteringGlobal: 0,
			generatedAt: 0,
		},
		authorities: [],
		metrics,
		centrality,
		clustering: [],
		cocitation: [],
		similarities: [],
		predictions: [],
		mocSuggestions: [],
		truncated: {},
	};
}

interface Harness {
	deps: (port: AiProviderPort) => SemanticSuggestionsDeps;
	port: StubEmbedPort;
	excerptCalls: string[];
	cache: EmbeddingCache;
}

function harness(
	facts: ReadonlyMap<string, NoteFacts>,
	excerpts: Readonly<Record<string, string>>,
	report: AnalysisReport | null,
	vectors: ReadonlyMap<string, readonly number[]>,
): Harness {
	const port = new StubEmbedPort(vectors);
	const cache = EmbeddingCache.memory();
	const excerptCalls: string[] = [];
	const deps = (p: AiProviderPort): SemanticSuggestionsDeps => ({
		port: p,
		cache,
		factsByPath: (path) => facts.get(path),
		excerptText: async (path) => {
			excerptCalls.push(path);
			return excerpts[path] ?? '';
		},
		metricsSupplier: async () => report,
	});
	return { deps, port, excerptCalls, cache };
}

/** Exact embedding text the service builds for one note (headings + excerpt). */
const textOf = (headings: readonly string[], excerpt: string): string =>
	[...headings, ...(excerpt === '' ? [] : [excerpt])].join('\n');

describe('proximityFor', () => {
	function proximityHarness() {
		const facts = new Map<string, NoteFacts>([
			['notes/active.md', factsFor('notes/active.md', ['Alpha'], 'notes')],
			['notes/close.md', factsFor('notes/close.md', ['Alpha'], 'notes')],
			['notes/mid.md', factsFor('notes/mid.md', ['Mid'], 'elsewhere')],
			['other/far.md', factsFor('other/far.md', ['Zulu'], 'other')],
			['unrelated/x.md', factsFor('unrelated/x.md', ['Alpha'], 'unrelated')],
		]);
		// Filler hubs: with more than the top-20 hub cut, the unrelated note
		// (lowest PageRank, other community, other folder) is in no anchor set.
		const fillerPaths = Array.from({ length: 18 }, (_, i) => `filler/f${String(i).padStart(2, '0')}.md`);
		for (const path of fillerPaths) facts.set(path, factsFor(path, [], 'filler'));
		const excerpts: Record<string, string> = {
			'notes/active.md': 'active body',
			'notes/close.md': 'close body',
			'notes/mid.md': 'mid body',
			'other/far.md': 'far body',
			'unrelated/x.md': 'active body',
		};
		const report = reportOf([
			metric('notes/active.md', { community: 2, pageRank: 0.1 }),
			metric('notes/close.md', { community: 9, pageRank: 0.05 }),
			metric('notes/mid.md', { community: 2, pageRank: 0.01 }),
			metric('other/far.md', { community: 7, pageRank: 0.99 }),
			metric('unrelated/x.md', { community: 5, pageRank: 0.001 }),
			...fillerPaths.map((path, i) => metric(path, { community: 4, pageRank: 0.5 + i * 0.01 })),
		]);
		const vectors = new Map<string, readonly number[]>([
			[textOf(['Alpha'], 'active body'), [1, 0]],
			[textOf(['Alpha'], 'close body'), [1, 0]],
			[textOf(['Mid'], 'mid body'), [1, 1]],
			[textOf(['Zulu'], 'far body'), [0, 1]],
			// unrelated/x.md would be a perfect match (same text as active would
			// be [1, 0]) but it is in no anchor set, so it must never be scored.
			[textOf(['Alpha'], 'active body'), [1, 0]],
		]);
		return { facts, excerpts, report, vectors };
	}

	it('ranks anchored candidates, maps the existing kind with the semantic marker, and excerpts only requested paths', async () => {
		const { facts, excerpts, report, vectors } = proximityHarness();
		const h = harness(facts, excerpts, report, vectors);
		const service = buildSemanticSuggestionsService(h.deps(h.port));
		expect(service).not.toBeNull();
		// Late binding: the cache opens after the service in production composition.
		service?.attachCache(EmbeddingCache.memory());
		const result = await service?.proximityFor('notes/active.md');
		expect(result?.map((entry) => entry.path)).toEqual(['notes/close.md', 'notes/mid.md']);
		expect(result?.[0]?.score).toBe(1);
		expect(result?.[1]?.score).toBeCloseTo(Math.SQRT1_2, 3);
		expect(result?.[0]?.explanation).toContain('notes/active.md');
		expect(result?.[0]?.suggestion).toEqual({
			kind: 'add-outgoing-links',
			payload: {
				note: 'notes/active.md',
				inboundSample: ['notes/close.md'],
				edgeKind: 'semantic',
				score: 1,
			},
		});
		// The active note and the anchored subset are excerpted; the
		// unanchored note is never read and never scored, despite a perfect text.
		for (const path of ['notes/active.md', 'notes/close.md', 'notes/mid.md', 'other/far.md']) {
			expect(h.excerptCalls).toContain(path);
		}
		expect(h.excerptCalls).not.toContain('unrelated/x.md');
	});

	it('skips a live dimension-mismatched vector instead of scoring it', async () => {
		const { facts, excerpts, report, vectors } = proximityHarness();
		vectors.set(textOf(['Alpha'], 'close body'), [1, 0, 0]);
		const h = harness(facts, excerpts, report, vectors);
		const service = buildSemanticSuggestionsService(h.deps(h.port));
		const result = await service?.proximityFor('notes/active.md');
		expect(result?.map((entry) => entry.path)).toEqual(['notes/mid.md']);
	});

	it('treats a cached dimension-mismatched row as a miss and re-embeds it', async () => {
		const { facts, excerpts, report, vectors } = proximityHarness();
		const h = harness(facts, excerpts, report, vectors);
		await h.cache.put('stub-model', textOf(['Alpha'], 'close body'), new Float32Array([1, 0, 0]));
		const service = buildSemanticSuggestionsService(h.deps(h.port));
		const result = await service?.proximityFor('notes/active.md');
		expect(result?.[0]?.path).toBe('notes/close.md');
		// The poisoned row was dropped as a miss: the live stub embedded its text.
		const embeddedTexts = h.port.embedCalls.flat();
		expect(embeddedTexts).toContain(textOf(['Alpha'], 'close body'));
	});

	it('returns an empty list when embedding fails, facts are missing, or no report exists', async () => {
		const { facts, excerpts, report, vectors } = proximityHarness();
		const failing = harness(facts, excerpts, report, vectors);
		failing.port.failEmbed = true;
		const failingService = buildSemanticSuggestionsService(failing.deps(failing.port));
		await expect(failingService?.proximityFor('notes/active.md')).resolves.toEqual([]);

		const noReport = harness(facts, excerpts, null, vectors);
		const noReportService = buildSemanticSuggestionsService(noReport.deps(noReport.port));
		await expect(noReportService?.proximityFor('notes/active.md')).resolves.toEqual([]);

		const ok = harness(facts, excerpts, report, vectors);
		const okService = buildSemanticSuggestionsService(ok.deps(ok.port));
		await expect(okService?.proximityFor('notes/missing.md')).resolves.toEqual([]);
	});
});

describe('proximity surfacing bounds', () => {
	it('filters near-zero similarities below the relevance floor and records the reason', async () => {
		const facts = new Map<string, NoteFacts>([
			['notes/active.md', factsFor('notes/active.md', ['Alpha'], 'notes')],
			['notes/close.md', factsFor('notes/close.md', ['Alpha'], 'notes')],
		]);
		const report = reportOf([
			metric('notes/active.md', { community: 1, pageRank: 0.9 }),
			metric('notes/close.md', { community: 1, pageRank: 0.8 }),
		]);
		// Cosine ~0.1: positive, but far below any relevance floor.
		const vectors = new Map<string, readonly number[]>([
			[textOf(['Alpha'], 'active body'), [1, 0]],
			[textOf(['Alpha'], 'close body'), [1, 9.95]],
		]);
		const h = harness(
			facts,
			{ 'notes/active.md': 'active body', 'notes/close.md': 'close body' },
			report,
			vectors,
		);
		const service = buildSemanticSuggestionsService(h.deps(h.port));
		await expect(service?.proximityFor('notes/active.md')).resolves.toEqual([]);
		expect(service?.lastProximityEmptyReason).toBe('below-threshold');
	});

	it('chunks embed batches and reads excerpts with bounded concurrency', async () => {
		const paths = Array.from({ length: 70 }, (_, i) => `notes/n${String(i).padStart(2, '0')}.md`);
		const facts = new Map<string, NoteFacts>([
			['notes/active.md', factsFor('notes/active.md', ['Alpha'], 'notes')],
			...paths.map((path) => [path, factsFor(path, ['Alpha'], 'notes')] as [string, NoteFacts]),
		]);
		const report = reportOf([
			metric('notes/active.md', { community: 1, pageRank: 0.9 }),
			...paths.map((path) => metric(path, { community: 1, pageRank: 0.5 })),
		]);
		const excerpts: Record<string, string> = { 'notes/active.md': 'active body' };
		for (const path of paths) excerpts[path] = 'close body';
		const vectors = new Map<string, readonly number[]>([
			[textOf(['Alpha'], 'active body'), [1, 0]],
			[textOf(['Alpha'], 'close body'), [1, 0]],
		]);
		const h = harness(facts, excerpts, report, vectors);
		let activeReads = 0;
		let maxActiveReads = 0;
		const deps = h.deps(h.port);
		const service = buildSemanticSuggestionsService({
			...deps,
			excerptText: async (path) => {
				activeReads += 1;
				maxActiveReads = Math.max(maxActiveReads, activeReads);
				await new Promise((resolve) => window.setTimeout(resolve, 1));
				activeReads -= 1;
				return excerpts[path] ?? '';
			},
		});
		const result = await service?.proximityFor('notes/active.md', 5);
		expect(result).toHaveLength(5);
		for (const call of h.port.embedCalls) {
			expect(call.length).toBeLessThanOrEqual(64);
		}
		expect(maxActiveReads).toBeGreaterThan(1);
		expect(maxActiveReads).toBeLessThanOrEqual(16);
	});
});

describe('embed budget (hung provider)', () => {
	it('times out a hung embed leg instead of wedging proximity forever', async () => {
		vi.useFakeTimers();
		try {
			const facts = new Map<string, NoteFacts>([
				['notes/active.md', factsFor('notes/active.md', ['Alpha'], 'notes')],
				['notes/close.md', factsFor('notes/close.md', ['Alpha'], 'notes')],
			]);
			const report = reportOf([
				metric('notes/active.md', { community: 1, pageRank: 0.9 }),
				metric('notes/close.md', { community: 1, pageRank: 0.8 }),
			]);
			const h = harness(
				facts,
				{ 'notes/active.md': 'active body', 'notes/close.md': 'close body' },
				report,
				new Map(),
			);
			h.port.hangEmbed = true;
			const service = buildSemanticSuggestionsService({
				...h.deps(h.port),
				cache: null,
				embedTimeoutMs: 3000,
			});
			const promise = service?.proximityFor('notes/active.md');
			let settled = false;
			void promise?.then(() => {
				settled = true;
			});
			await vi.advanceTimersByTimeAsync(2999);
			expect(settled).toBe(false);
			await vi.advanceTimersByTimeAsync(1);
			await expect(promise).resolves.toEqual([]);
			expect(settled).toBe(true);
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});
});

describe('crossThematicCandidates', () => {
	function thematicHarness() {
		const facts = new Map<string, NoteFacts>([
			['a/one.md', factsFor('a/one.md', ['Alpha group'], 'a')],
			['a/two.md', factsFor('a/two.md', ['Alpha group'], 'a')],
			['b/one.md', factsFor('b/one.md', ['Beta group'], 'b')],
			['b/two.md', factsFor('b/two.md', ['Beta group'], 'b')],
			['c/one.md', factsFor('c/one.md', ['Gamma group'], 'c')],
			['c/two.md', factsFor('c/two.md', ['Gamma group'], 'c')],
		]);
		const excerpts: Record<string, string> = {
			'a/one.md': 'a body',
			'a/two.md': 'a body',
			'b/one.md': 'b body',
			'b/two.md': 'b body',
			'c/one.md': 'c body',
			'c/two.md': 'c body',
		};
		const metrics = [
			metric('a/one.md', { community: 1 }),
			metric('a/two.md', { community: 1 }),
			metric('b/one.md', { community: 2 }),
			metric('b/two.md', { community: 2 }),
			metric('c/one.md', { community: 3 }),
			metric('c/two.md', { community: 3 }),
		];
		const report = reportOf(metrics, [
			{ path: 'a/one.md', betweenness: 0.1, closenessHarmonic: 0 },
			{ path: 'b/one.md', betweenness: 0.9, closenessHarmonic: 0 },
			{ path: 'b/two.md', betweenness: 0.2, closenessHarmonic: 0 },
		]);
		const vectors = new Map<string, readonly number[]>([
			[textOf(['Alpha group'], 'a body'), [1, 0]],
			[textOf(['Beta group'], 'b body'), [1, 0.2]],
			[textOf(['Gamma group'], 'c body'), [-1, 0]],
		]);
		return { facts, excerpts, report, vectors, metrics };
	}

	it('pairs only communities clearing the threshold, names both, and attaches the bridge note', async () => {
		expect(CROSS_THEMATIC_THRESHOLD).toBe(0.5);
		const { facts, excerpts, report, vectors } = thematicHarness();
		const h = harness(facts, excerpts, report, vectors);
		const service = buildSemanticSuggestionsService(h.deps(h.port));
		const result = await service?.crossThematicCandidates(report);
		expect(result).toHaveLength(1);
		const pair = result?.[0];
		expect(pair?.communities).toEqual([1, 2]);
		expect(pair?.score).toBeGreaterThanOrEqual(CROSS_THEMATIC_THRESHOLD);
		expect(pair?.bridgeNote).toBe('b/one.md');
		expect(pair?.explanation).toContain('1');
		expect(pair?.explanation).toContain('2');
		expect(pair?.explanation).toContain('b/one.md');
		expect(pair?.suggestion.kind).toBe('strengthen-bridge');
		expect(pair?.suggestion.payload).toMatchObject({
			note: 'b/one.md',
			communities: [1, 2],
			bridgeNote: 'b/one.md',
		});
	});

	it('allocates the member budget round-robin so later communities still get centroids', async () => {
		const manyPaths = Array.from({ length: 600 }, (_, i) => `a/m${String(i).padStart(3, '0')}.md`);
		const facts = new Map<string, NoteFacts>();
		for (const path of manyPaths) facts.set(path, factsFor(path, ['Group zero'], 'a'));
		facts.set('b/one.md', factsFor('b/one.md', ['Group one'], 'b'));
		facts.set('c/one.md', factsFor('c/one.md', ['Group two'], 'c'));
		const excerpts: Record<string, string> = { 'b/one.md': 'b body', 'c/one.md': 'c body' };
		for (const path of manyPaths) excerpts[path] = 'a body';
		const report = reportOf([
			...manyPaths.map((path) => metric(path, { community: 0 })),
			metric('b/one.md', { community: 1 }),
			metric('c/one.md', { community: 2 }),
		]);
		const vectors = new Map<string, readonly number[]>([
			[textOf(['Group zero'], 'a body'), [1, 0]],
			[textOf(['Group one'], 'b body'), [1, 0]],
			[textOf(['Group two'], 'c body'), [-1, 0]],
		]);
		const h = harness(facts, excerpts, report, vectors);
		const service = buildSemanticSuggestionsService(h.deps(h.port));
		const result = await service?.crossThematicCandidates(report);
		// Community 0 alone blows the 512 budget community-by-community;
		// round-robin still samples communities 1 and 2, so [0, 1] pairs.
		expect(result?.map((entry) => entry.communities)).toContainEqual([0, 1]);
	});

	it('returns an empty list with no vectors, no communities, or embedding failure', async () => {
		const { facts, excerpts, report, vectors, metrics } = thematicHarness();
		const h = harness(facts, excerpts, report, vectors);
		const service = buildSemanticSuggestionsService(h.deps(h.port));

		const noCommunities = reportOf(metrics.map((entry) => ({ ...entry, community: null })));
		await expect(service?.crossThematicCandidates(noCommunities)).resolves.toEqual([]);

		h.port.failEmbed = true;
		await expect(service?.crossThematicCandidates(report)).resolves.toEqual([]);
	});
});

describe('buildSemanticSuggestionsService', () => {
	it('leaves the service undefined with no embed-capable provider and makes no embed calls', async () => {
		const { facts, excerpts, report, vectors } = proximityHarnessLike();
		const h = harness(facts, excerpts, report, vectors);
		const disabled = buildSemanticSuggestionsService(h.deps(new DisabledAiPort()));
		expect(disabled).toBeNull();
		expect(buildSemanticSuggestionsService(null)).toBeNull();
		// The builders were never constructed or called: zero embed transport work.
		expect(h.port.embedCalls).toEqual([]);
	});
});

describe('planner seam (builder output plans through the real registry)', () => {
	it('plans a proximity suggestion into one append-link step', async () => {
		const facts = new Map<string, NoteFacts>([
			['notes/active.md', factsFor('notes/active.md', ['Alpha'], 'notes')],
			['notes/close.md', factsFor('notes/close.md', ['Alpha'], 'notes')],
		]);
		const report = reportOf([
			metric('notes/active.md', { community: 1, pageRank: 0.9 }),
			metric('notes/close.md', { community: 1, pageRank: 0.8 }),
		]);
		const vectors = new Map<string, readonly number[]>([
			[textOf(['Alpha'], 'active body'), [1, 0]],
			[textOf(['Alpha'], 'close body'), [1, 0]],
		]);
		const h = harness(
			facts,
			{ 'notes/active.md': 'active body', 'notes/close.md': 'close body' },
			report,
			vectors,
		);
		const service = buildSemanticSuggestionsService(h.deps(h.port));
		const candidates = await service?.proximityFor('notes/active.md');
		const suggestion = candidates?.[0]?.suggestion;
		expect(suggestion).toBeDefined();
		const planned = await planForSuggestion(suggestion as NonNullable<typeof suggestion>);
		expect(planned.ok).toBe(true);
		if (planned.ok) {
			expect(planned.value.steps).toEqual([
				{ kind: 'append-link', file: 'notes/active.md', linktext: 'notes/close' },
			]);
		}
	});

	it('plans a cross-thematic suggestion into one append-link step on the bridge note', async () => {
		const metrics = [
			metric('a/one.md', { community: 1 }),
			metric('b/one.md', { community: 2 }),
		];
		const facts = new Map<string, NoteFacts>([
			['a/one.md', factsFor('a/one.md', ['Alpha group'], 'a')],
			['b/one.md', factsFor('b/one.md', ['Beta group'], 'b')],
		]);
		const report = reportOf(metrics, [{ path: 'b/one.md', betweenness: 0.9, closenessHarmonic: 0 }]);
		const vectors = new Map<string, readonly number[]>([
			[textOf(['Alpha group'], 'a body'), [1, 0]],
			[textOf(['Beta group'], 'b body'), [1, 0.2]],
		]);
		const h = harness(facts, { 'a/one.md': 'a body', 'b/one.md': 'b body' }, report, vectors);
		const service = buildSemanticSuggestionsService(h.deps(h.port));
		const candidates = await service?.crossThematicCandidates(report);
		const suggestion = candidates?.[0]?.suggestion;
		expect(suggestion).toBeDefined();
		const planned = await planForSuggestion(suggestion as NonNullable<typeof suggestion>);
		expect(planned.ok).toBe(true);
		if (planned.ok) {
			expect(planned.value.steps).toEqual([
				{ kind: 'append-link', file: 'b/one.md', linktext: 'a/one' },
			]);
		}
	});
});

function proximityHarnessLike() {
	const facts = new Map<string, NoteFacts>([
		['notes/active.md', factsFor('notes/active.md', ['Alpha'], 'notes')],
	]);
	const report = reportOf([metric('notes/active.md', { community: 1, pageRank: 0.5 })]);
	return { facts, excerpts: {}, report, vectors: new Map<string, readonly number[]>() };
}
