import { describe, expect, it } from 'vitest';
import { CircuitBreaker } from '../../src/integrations/breaker';
import {
	DATACORE_LIMITS,
	createDatacoreAdapter,
	datacorePageProjectionSchema,
	type DatacoreAdapter,
} from '../../src/integrations/datacore';
import { createDatacoreFake } from './fakes';

/**
 * The Datacore enrichment adapter contract against the pinned 0.1.29 shape:
 * a bounded zod-validated readPage projection and a tryQuery translation of
 * Datacore's {successful, value|error} class pair, every call through the
 * shared breaker. Structural fakes only - no real ecosystem plugin runs.
 */

const makeBreaker = (retryBudget = 0): CircuitBreaker =>
	new CircuitBreaker('datacore', { now: () => 0, constants: { retryBudget } });

const makeAdapter = (plugin: unknown, breaker = makeBreaker()): DatacoreAdapter =>
	createDatacoreAdapter({ plugin, breaker });

describe('Datacore adapter readiness', () => {
	it('is available only for the pinned 0.1 line with callable tryQuery and page', () => {
		expect(makeAdapter(createDatacoreFake()).isAvailable()).toBe(true);
		expect(
			makeAdapter({ manifest: { version: '0.2.0' }, api: { tryQuery: () => {}, page: () => {} } })
				.isAvailable(),
		).toBe(false);
		expect(
			makeAdapter({ manifest: { version: '0.1.29' }, api: { tryQuery: () => {} } }).isAvailable(),
		).toBe(false);
	});
});

describe('Datacore adapter readPage', () => {
	it('projects a valid 0.1.29 page into the capped plain projection', async () => {
		const plugin = createDatacoreFake({
			page: (path) => ({
				$path: path,
				$name: 'alpha',
				$frontmatter: {},
				$tags: ['#alpha', '#beta'],
				$links: [
					{ path: 'notes/beta.md', type: 'header' },
					{ path: 'notes/gamma.md' },
				],
				$infields: { up: 'notes/beta.md', status: 'open' },
				$sections: [{ label: 'body' }, { label: 'more' }],
			}),
		});
		const adapter = makeAdapter(plugin);

		const result = await adapter.readPage('notes/alpha.md');

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value).toEqual({
			path: 'notes/alpha.md',
			tags: ['#alpha', '#beta'],
			links: [{ path: 'notes/beta.md', type: 'header' }, { path: 'notes/gamma.md' }],
			inlineFieldKeys: ['up', 'status'],
			sectionCount: 2,
		});
		expect(
			datacorePageProjectionSchema.safeParse(JSON.parse(JSON.stringify(result.value))).success,
		).toBe(true);
		expect(plugin.pageCalls).toEqual(['notes/alpha.md']);
	});

	it('truncates present-but-over-cap arrays to the documented caps', async () => {
		const plugin = createDatacoreFake({
			page: (path) => ({
				$path: path,
				$tags: Array.from({ length: DATACORE_LIMITS.tags + 10 }, (_, index) => `#t${index}`),
				$links: Array.from({ length: DATACORE_LIMITS.links + 10 }, (_, index) => ({
					path: `notes/link-${index}.md`,
				})),
				$infields: Object.fromEntries(
					Array.from({ length: DATACORE_LIMITS.inlineFieldKeys + 10 }, (_, index) => [
						`field${index}`,
						index,
					]),
				),
				$sections: Array.from({ length: 12 }, () => ({})),
			}),
		});

		const result = await makeAdapter(plugin).readPage('notes/alpha.md');

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value.tags).toHaveLength(DATACORE_LIMITS.tags);
		expect(result.value.links).toHaveLength(DATACORE_LIMITS.links);
		expect(result.value.inlineFieldKeys).toHaveLength(DATACORE_LIMITS.inlineFieldKeys);
		expect(result.value.sectionCount).toBe(12);
	});

	it('degrades garbage page values to typed parse or unavailable errors without throwing', async () => {
		const garbageValues: unknown[] = [
			null,
			'text',
			7,
			[],
			{ $tags: 'nope' },
			{ $tags: [], $links: 'nope' },
			{ $tags: [], $links: [], $infields: 'nope' },
			{ $tags: [], $links: [], $infields: {}, $sections: 'nope' },
			{ $tags: [7], $links: [], $infields: {}, $sections: [] },
			{ $tags: [], $links: [null], $infields: {}, $sections: [] },
			{ $tags: [], $links: [{ path: 7 }], $infields: {}, $sections: [] },
		];
		for (const value of garbageValues) {
			const result = await makeAdapter(createDatacoreFake({ page: () => value })).readPage(
				'notes/alpha.md',
			);
			expect(result.ok).toBe(false);
			if (result.ok) continue;
			expect(['parse', 'unavailable']).toContain(result.error.kind);
		}
	});

	it('never throws on hostile getters or hostile array elements', async () => {
		const hostilePage = new Proxy(
			{},
			{
				get(): never {
					throw new Error('hostile page getter');
				},
			},
		);
		const hostileArray = new Proxy([] as unknown[], {
			get(target, key, receiver): unknown {
				if (key === 'length') return 140;
				void target;
				void receiver;
				throw new Error('hostile array getter');
			},
		});

		for (const value of [hostilePage, { $tags: hostileArray }]) {
			let result: Awaited<ReturnType<DatacoreAdapter['readPage']>> | undefined;
			await expect(
				(async () => {
					result = await makeAdapter(createDatacoreFake({ page: () => value })).readPage(
						'notes/alpha.md',
					);
				})(),
			).resolves.toBeUndefined();
			expect(result?.ok).toBe(false);
		}
	});

	it('returns typed unavailable when the api or its methods are absent', async () => {
		const pageAbsent: unknown[] = [
			undefined,
			{},
			{ api: {} },
			{ api: { tryQuery: () => Promise.resolve({ successful: true, value: [] }) } },
		];
		for (const plugin of pageAbsent) {
			const result = await makeAdapter(plugin).readPage('notes/alpha.md');
			expect(result.ok).toBe(false);
			if (!result.ok) expect(result.error.kind).toBe('unavailable');
		}
		const queryAbsent: unknown[] = [undefined, {}, { api: {} }, { api: { page: () => ({}) } }];
		for (const plugin of queryAbsent) {
			const result = await makeAdapter(plugin).tryQuery('LIST');
			expect(result.ok).toBe(false);
			if (!result.ok) expect(result.error.kind).toBe('unavailable');
		}
	});

	it('rejects a non-string path with a typed parse error before any api call', async () => {
		const plugin = createDatacoreFake();
		const result = await makeAdapter(plugin).readPage(7 as unknown as string);

		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error.kind).toBe('parse');
		expect(plugin.pageCalls).toEqual([]);
	});
});

describe('Datacore adapter tryQuery', () => {
	it('calls tryQuery only, maps the Datacore result pair and caps rows', async () => {
		const rows = Array.from({ length: DATACORE_LIMITS.queryRows + 50 }, (_, index) => ({
			index,
		}));
		const plugin = createDatacoreFake({ tryQuery: () => ({ successful: true, value: rows }) });

		const result = await makeAdapter(plugin).tryQuery('LIST FROM #tag', 1000);

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value).toHaveLength(DATACORE_LIMITS.queryRows);
		expect(plugin.tryQueryCalls).toHaveLength(1);
		expect(plugin.tryQueryCalls[0]?.query).toBe('LIST FROM #tag');
		expect(plugin.queryCalls).toEqual([]);
	});

	it('clamps the row limit into 1..200 with a default of 50', async () => {
		const rows = Array.from({ length: 300 }, (_, index) => index);
		const plugin = createDatacoreFake({ tryQuery: () => ({ successful: true, value: rows }) });
		const adapter = makeAdapter(plugin);
		const cases: Array<[number | undefined, number]> = [
			[undefined, DATACORE_LIMITS.queryDefault],
			[0, 1],
			[-5, 1],
			[1.9, 1],
			[500, DATACORE_LIMITS.queryRows],
		];
		for (const [limit, expected] of cases) {
			const result = await adapter.tryQuery('LIST', limit);
			expect(result.ok).toBe(true);
			if (result.ok) expect(result.value).toHaveLength(expected);
		}
	});

	it('maps a failed Datacore query to query_failed and malformed results to parse', async () => {
		const failed = await makeAdapter(
			createDatacoreFake({ tryQuery: () => ({ successful: false, error: 'bad query' }) }),
		).tryQuery('LIST');
		expect(failed.ok).toBe(false);
		if (!failed.ok) {
			expect(failed.error.kind).toBe('query_failed');
			if (failed.error.kind === 'query_failed') {
				expect(failed.error.message).toContain('bad query');
			}
		}

		const malformed: unknown[] = [
			{},
			{ successful: 'yes' },
			{ successful: true, value: 'nope' },
			{ successful: true },
			null,
			7,
		];
		for (const value of malformed) {
			const result = await makeAdapter(
				createDatacoreFake({ tryQuery: () => value }),
			).tryQuery('LIST');
			expect(result.ok).toBe(false);
			if (!result.ok) expect(result.error.kind).toBe('parse');
		}
	});

	it('rejects a non-string query with a typed parse error before any api call', async () => {
		const plugin = createDatacoreFake();
		const result = await makeAdapter(plugin).tryQuery(7 as unknown as string);

		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error.kind).toBe('parse');
		expect(plugin.tryQueryCalls).toEqual([]);
	});
});
