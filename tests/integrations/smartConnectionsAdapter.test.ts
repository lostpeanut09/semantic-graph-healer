import { afterEach, describe, expect, it, vi } from 'vitest';
import { CircuitBreaker } from '../../src/integrations/breaker';
import {
	SMART_CONNECTIONS_LIMITS,
	createSmartConnectionsAdapter,
	type SmartConnectionsAdapter,
	type SmartConnectionsAdapterDeps,
} from '../../src/integrations/smartConnections';
import type { HiddenVaultReader } from '../../src/integrations/ports';
import {
	createDeferred,
	createHiddenVaultReaderFake,
	createSmartConnectionsFakeEnv,
	type HiddenVaultReaderFakeOptions,
} from './fakes';

/**
 * The Smart Connections similarity adapter contract against the 4.7.2 /
 * Smart Environment v3 shape: guarded structural reads of the five callable
 * similarity surfaces, zod normalization to clamped plain `{path, score}`
 * matches, deterministic ordering and a bounded limit - every call through
 * the shared breaker. Structural fakes only; no real ecosystem plugin runs.
 */

afterEach(() => {
	vi.useRealTimers();
});

const makeBreaker = (retryBudget = 0): CircuitBreaker =>
	new CircuitBreaker('smart-connections', { now: () => 0, constants: { retryBudget } });

const gateOf = (ready: boolean): { hasSmartSimilarity: () => boolean } => ({
	hasSmartSimilarity: () => ready,
});

const makeAdapter = (deps: Partial<SmartConnectionsAdapterDeps> = {}): SmartConnectionsAdapter =>
	createSmartConnectionsAdapter({
		gate: gateOf(false),
		plugin: {},
		breaker: makeBreaker(),
		...deps,
	});

/** A plugin whose every property read throws and is counted. */
function hostilePlugin(): { readonly plugin: unknown; readonly accesses: () => number } {
	let accesses = 0;
	const plugin = new Proxy(
		{},
		{
			get(): never {
				accesses += 1;
				throw new Error('hostile plugin getter');
			},
			has(): never {
				accesses += 1;
				throw new Error('hostile plugin has trap');
			},
		},
	);
	return { plugin, accesses: () => accesses };
}

/** One custom smart_sources container (no fake wrapper) for hostile getters. */
function smartSourcesContainer(overrides: Record<string, unknown>): Record<string, unknown> {
	return { items: {}, ...overrides };
}

describe('Smart Connections adapter gate', () => {
	it('returns typed unavailable with zero plugin accesses when the gate is false and no reader is injected', async () => {
		const hostile = hostilePlugin();
		const adapter = makeAdapter({ gate: gateOf(false), plugin: hostile.plugin });

		expect(adapter.isAvailable()).toBe(false);
		const result = await adapter.findSimilar('notes/alpha.md');

		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error.kind).toBe('unavailable');
		expect(hostile.accesses()).toBe(0);
	});

	it('treats a throwing gate as not ready and never throws', async () => {
		const hostile = hostilePlugin();
		const adapter = makeAdapter({
			gate: {
				hasSmartSimilarity: () => {
					throw new Error('gate exploded');
				},
			},
			plugin: hostile.plugin,
		});

		expect(adapter.isAvailable()).toBe(false);
		const result = await adapter.findSimilar('notes/alpha.md');
		expect(result.ok).toBe(false);
		expect(hostile.accesses()).toBe(0);
	});

	it('reports isAvailable from the gate surface or an injected reader', () => {
		const env = createSmartConnectionsFakeEnv();
		expect(makeAdapter({ gate: gateOf(true), plugin: { env } }).isAvailable()).toBe(true);
		expect(makeAdapter({ gate: gateOf(true), plugin: {} }).isAvailable()).toBe(false);
		expect(makeAdapter({ gate: gateOf(false), plugin: { env } }).isAvailable()).toBe(false);
		expect(
			makeAdapter({ gate: gateOf(false), reader: createHiddenVaultReaderFake() }).isAvailable(),
		).toBe(true);
	});

	it('rejects a non-string path with a typed parse error before any surface access', async () => {
		const calls: unknown[] = [];
		const env = createSmartConnectionsFakeEnv({
			findConnections: (...args) => {
				calls.push(args);
				return [];
			},
		});
		const result = await makeAdapter({ gate: gateOf(true), plugin: { env } }).findSimilar(
			7 as unknown as string,
		);

		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error.kind).toBe('parse');
		expect(calls).toEqual([]);
	});
});

describe('Smart Connections adapter env surfaces', () => {
	it('normalizes find_connections results, drops self, clamps scores and sorts deterministically', async () => {
		const env = createSmartConnectionsFakeEnv({
			findConnections: () => [
				{ path: 'notes/alpha.md', score: 0.99 },
				{ path: 'notes/gamma.md', score: 0.4 },
				{ path: 'notes/beta.md', score: 0.4 },
				{ path: 'notes/high.md', score: 3 },
				{ path: 'notes/low.md', score: -2 },
			],
		});

		const result = await makeAdapter({ gate: gateOf(true), plugin: { env } }).findSimilar(
			'notes/alpha.md',
		);

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value).toEqual([
			{ path: 'notes/high.md', score: 1 },
			{ path: 'notes/beta.md', score: 0.4 },
			{ path: 'notes/gamma.md', score: 0.4 },
			{ path: 'notes/low.md', score: 0 },
		]);
	});

	it('drops malformed entries and accepts the four documented result variants', async () => {
		const env = createSmartConnectionsFakeEnv({
			findConnections: () => [
				{ path: 'notes/alpha.md', score: 0.5 },
				{ path: '', score: 0.5 },
				{ path: '   ', score: 0.5 },
				{ path: 7, score: 0.5 },
				{ path: 'notes/nan.md', score: Number.NaN },
				{ path: 'notes/inf.md', score: Number.POSITIVE_INFINITY },
				{ path: 'notes/no-score.md' },
				{ key: 'notes/viakey.md', score: 0.2 },
				{ item: { path: 'notes/viaitem.md' }, score: 0.3 },
				{ item: { key: 'notes/viaitemkey.md' }, score: 0.1 },
				null,
				7,
				'text',
				[],
			],
		});

		const result = await makeAdapter({ gate: gateOf(true), plugin: { env } }).findSimilar(
			'notes/alpha.md',
		);

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value).toEqual([
			{ path: 'notes/viaitem.md', score: 0.3 },
			{ path: 'notes/viakey.md', score: 0.2 },
			{ path: 'notes/viaitemkey.md', score: 0.1 },
		]);
	});

	it('slices raw arrays to the 500-entry cap before validating', async () => {
		const rows = [
			...Array.from({ length: 500 }, (_, index) => ({ path: `notes/low-${index}.md`, score: 0.1 })),
			...Array.from({ length: 100 }, (_, index) => ({ path: `notes/high-${index}.md`, score: 0.9 })),
		];
		const env = createSmartConnectionsFakeEnv({ findConnections: () => rows });

		const result = await makeAdapter({ gate: gateOf(true), plugin: { env } }).findSimilar(
			'notes/alpha.md',
			50,
		);

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value).toHaveLength(50);
		expect(result.value.every((match) => match.score === 0.1)).toBe(true);
		expect(result.value.some((match) => match.path.startsWith('notes/high-'))).toBe(false);
	});

	it('clamps the limit into 1..50 with a default of 10', async () => {
		const env = createSmartConnectionsFakeEnv({
			findConnections: () =>
				Array.from({ length: 60 }, (_, index) => ({
					path: `notes/note-${String(index).padStart(2, '0')}.md`,
					score: 1 - index / 100,
				})),
		});
		const adapter = makeAdapter({ gate: gateOf(true), plugin: { env } });
		const cases: Array<[number | undefined, number]> = [
			[undefined, 10],
			[0, 1],
			[-5, 1],
			[1.9, 1],
			[2, 2],
			[1000, 50],
		];
		for (const [limit, expected] of cases) {
			const result = await adapter.findSimilar('notes/alpha.md', limit);
			expect(result.ok).toBe(true);
			if (result.ok) expect(result.value).toHaveLength(expected);
		}
	});

	it('walks the surface order and falls back when a surface throws', async () => {
		const env = createSmartConnectionsFakeEnv({
			findConnections: () => {
				throw new Error('find_connections exploded');
			},
			search: () => [{ path: 'notes/beta.md', score: 0.5 }],
		});

		const result = await makeAdapter({ gate: gateOf(true), plugin: { env } }).findSimilar(
			'notes/alpha.md',
			7,
		);

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value).toEqual([{ path: 'notes/beta.md', score: 0.5 }]);
		expect(env.calls.map((call) => call.method)).toEqual(['find_connections', 'search']);
		expect(env.calls[1]?.args).toEqual(['notes/alpha.md', { limit: 7 }]);
	});

	it('supports search, find, top_k and embeddings.top_k surfaces with guarded reads', async () => {
		const searchEnv = createSmartConnectionsFakeEnv({
			findConnections: () => {
				throw new Error('boom');
			},
			search: (path, args) => {
				expect(path).toBe('notes/alpha.md');
				expect(args[0]).toEqual({ limit: 5 });
				return [{ path: 'notes/via-search.md', score: 0.4 }];
			},
		});
		const searchResult = await makeAdapter({ gate: gateOf(true), plugin: { env: searchEnv } }).findSimilar(
			'notes/alpha.md',
			5,
		);
		expect(searchResult.ok).toBe(true);

		const findEnv = createSmartConnectionsFakeEnv({
			findConnections: () => {
				throw new Error('boom');
			},
			search: () => {
				throw new Error('boom');
			},
			find: () => [{ path: 'notes/via-find.md', score: 0.3 }],
		});
		const findResult = await makeAdapter({ gate: gateOf(true), plugin: { env: findEnv } }).findSimilar(
			'notes/alpha.md',
			5,
		);
		expect(findResult.ok).toBe(true);
		expect(findEnv.calls.find((call) => call.method === 'find')?.args[0]).toEqual({
			query: 'notes/alpha.md',
			limit: 5,
		});

		const topKEnv = createSmartConnectionsFakeEnv({
			items: { 'notes/alpha.md': [1, 0] },
			findConnections: () => {
				throw new Error('boom');
			},
			search: () => {
				throw new Error('boom');
			},
			find: () => {
				throw new Error('boom');
			},
			topK: () => [{ path: 'notes/via-top-k.md', score: 0.2 }],
		});
		const topKResult = await makeAdapter({ gate: gateOf(true), plugin: { env: topKEnv } }).findSimilar(
			'notes/alpha.md',
			5,
		);
		expect(topKResult.ok).toBe(true);
		expect(topKEnv.calls.find((call) => call.method === 'top_k')?.args[0]).toEqual({
			vec: [1, 0],
			k: 5,
		});

		const embeddingsEnv = createSmartConnectionsFakeEnv({
			items: { 'notes/alpha.md': [0, 1] },
			findConnections: () => {
				throw new Error('boom');
			},
			search: () => {
				throw new Error('boom');
			},
			find: () => {
				throw new Error('boom');
			},
			topK: () => {
				throw new Error('boom');
			},
			embeddingsTopK: () => [{ path: 'notes/via-embeddings.md', score: 0.1 }],
		});
		const embeddingsResult = await makeAdapter({
			gate: gateOf(true),
			plugin: { env: embeddingsEnv },
		}).findSimilar('notes/alpha.md', 5);
		expect(embeddingsResult.ok).toBe(true);
		expect(embeddingsEnv.calls.find((call) => call.method === 'embeddings.top_k')?.args[0]).toEqual({
			vec: [0, 1],
			k: 5,
		});
	});

	it('catches a hostile surface getter and tries the next surface', async () => {
		const smartSources = {
			items: {},
			get find_connections(): never {
				throw new Error('hostile find_connections getter');
			},
			search: () => Promise.resolve([{ path: 'notes/beta.md', score: 0.6 }]),
		};

		const result = await makeAdapter({
			gate: gateOf(true),
			plugin: { env: { smart_sources: smartSources } },
		}).findSimilar('notes/alpha.md');

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value).toEqual([{ path: 'notes/beta.md', score: 0.6 }]);
	});

	it('supports both sync and promise-returning surfaces', async () => {
		const syncEnv = { smart_sources: smartSourcesContainer({ find_connections: () => [{ path: 'notes/sync.md', score: 0.5 }] }) };
		const syncResult = await makeAdapter({ gate: gateOf(true), plugin: { env: syncEnv } }).findSimilar(
			'notes/alpha.md',
		);
		expect(syncResult.ok).toBe(true);

		const asyncEnv = {
			smart_sources: smartSourcesContainer({
				find_connections: () => Promise.resolve([{ path: 'notes/async.md', score: 0.5 }]),
			}),
		};
		const asyncResult = await makeAdapter({
			gate: gateOf(true),
			plugin: { env: asyncEnv },
		}).findSimilar('notes/alpha.md');
		expect(asyncResult.ok).toBe(true);
	});
});

describe('Smart Connections adapter normalization edges', () => {
	it('accepts an empty array as ok([])', async () => {
		const env = createSmartConnectionsFakeEnv({ findConnections: () => [] });
		const result = await makeAdapter({ gate: gateOf(true), plugin: { env } }).findSimilar(
			'notes/alpha.md',
		);
		expect(result).toEqual({ ok: true, value: [] });
	});

	it('maps a non-array result to a typed parse error', async () => {
		for (const value of ['nope', null, 7, { path: 'notes/beta.md', score: 0.5 }]) {
			const smartSources = smartSourcesContainer({ find_connections: () => value });
			const result = await makeAdapter({
				gate: gateOf(true),
				plugin: { env: { smart_sources: smartSources } },
			}).findSimilar('notes/alpha.md');
			expect(result.ok).toBe(false);
			if (!result.ok) expect(result.error.kind).toBe('parse');
		}
	});

	it('maps a non-empty array with zero valid entries to a typed parse error', async () => {
		const smartSources = smartSourcesContainer({
			find_connections: () => [
				{ path: '', score: 0.5 },
				{ path: 'notes/x.md', score: Number.NaN },
			],
		});
		const result = await makeAdapter({
			gate: gateOf(true),
			plugin: { env: { smart_sources: smartSources } },
		}).findSimilar('notes/alpha.md');
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error.kind).toBe('parse');
	});

	it('returns unavailable without throwing when a vector surface has no reachable vector', async () => {
		const smartSources = smartSourcesContainer({
			top_k: () => [{ path: 'notes/beta.md', score: 0.5 }],
			embeddings: { top_k: () => [{ path: 'notes/beta.md', score: 0.5 }] },
		});
		const result = await makeAdapter({
			gate: gateOf(true),
			plugin: { env: { smart_sources: smartSources } },
		}).findSimilar('notes/alpha.md');

		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error.kind).toBe('unavailable');
	});
});

describe('Smart Connections adapter breaker isolation', () => {
	it('maps sync throws and rejected promises to typed errors', async () => {
		const syncEnv = { smart_sources: smartSourcesContainer({ find_connections: () => { throw new Error('sync boom'); } }) };
		const syncResult = await makeAdapter({ gate: gateOf(true), plugin: { env: syncEnv } }).findSimilar(
			'notes/alpha.md',
		);
		expect(syncResult.ok).toBe(false);
		if (!syncResult.ok) expect(syncResult.error.kind).toBe('unavailable');

		const asyncEnv = {
			smart_sources: smartSourcesContainer({ find_connections: () => Promise.reject(new Error('async boom')) }),
		};
		const asyncResult = await makeAdapter({
			gate: gateOf(true),
			plugin: { env: asyncEnv },
		}).findSimilar('notes/alpha.md');
		expect(asyncResult.ok).toBe(false);
		if (!asyncResult.ok) expect(asyncResult.error.kind).toBe('unavailable');
	});

	it('times out a never-resolving surface at the call timeout and clears every timer', async () => {
		vi.useFakeTimers();
		const baseline = vi.getTimerCount();
		const breaker = makeBreaker();
		const deferred = createDeferred();
		const env = { smart_sources: smartSourcesContainer({ find_connections: () => deferred.promise }) };
		const adapter = makeAdapter({ gate: gateOf(true), plugin: { env }, breaker });

		const pending = adapter.findSimilar('notes/alpha.md');
		let settled = false;
		void pending.then(() => {
			settled = true;
		});
		await vi.advanceTimersByTimeAsync(breaker.constants.callTimeoutMs - 1);
		expect(settled).toBe(false);
		await vi.advanceTimersByTimeAsync(1);
		const result = await pending;
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error.kind).toBe('timeout');
		deferred.release([]);
		await Promise.resolve();
		expect(vi.getTimerCount()).toBe(baseline);
	});

	it('opens after two failed calls, returns circuit_open with zero further accesses, then recovers on a probe', async () => {
		let calls = 0;
		let fail = true;
		let now = 0;
		const smartSources = smartSourcesContainer({
			find_connections: () => {
				calls += 1;
				if (fail) throw new Error('boom');
				return [{ path: 'notes/beta.md', score: 0.5 }];
			},
		});
		const breaker = new CircuitBreaker('smart-connections', {
			now: () => now,
			constants: { retryBudget: 0 },
		});
		const adapter = makeAdapter({
			gate: gateOf(true),
			plugin: { env: { smart_sources: smartSources } },
			breaker,
		});

		for (let attempt = 0; attempt < 2; attempt += 1) {
			const result = await adapter.findSimilar('notes/alpha.md');
			expect(result.ok).toBe(false);
		}
		expect(breaker.state).toBe('open');
		const callsBefore = calls;
		const blocked = await adapter.findSimilar('notes/alpha.md');
		expect(blocked.ok).toBe(false);
		if (!blocked.ok) expect(blocked.error.kind).toBe('circuit_open');
		expect(calls).toBe(callsBefore);

		now += breaker.constants.cooldownMs;
		fail = false;
		const probe = await adapter.findSimilar('notes/alpha.md');
		expect(probe.ok).toBe(true);
		expect(breaker.state).toBe('closed');
	});
});

describe('Smart Connections .smart-env ajson fallback', () => {
	/** A 3.x multi fixture: one inline-vector ajson per note plus one malformed file. */
	const multiFixture = (): ReturnType<typeof createHiddenVaultReaderFake> =>
		createHiddenVaultReaderFake({
			files: {
				'.smart-env/multi/notes--alpha.md.ajson': JSON.stringify({
					key: 'notes/alpha.md',
					embeddings: { model: { vec: [1, 0] } },
				}),
				'.smart-env/multi/notes--beta.md.ajson': JSON.stringify({
					key: 'notes/beta.md',
					embeddings: { model: { vec: [1, 1] } },
				}),
				'.smart-env/multi/notes--gamma.md.ajson': JSON.stringify({
					key: 'notes/gamma.md',
					embeddings: { model: { vec: [0, 1] } },
				}),
				'.smart-env/multi/notes--broken.ajson': '{ not json',
			},
		});

	it('reads legacy multi ajson files and scores by clamped cosine in code-unit file order', async () => {
		const hostile = hostilePlugin();
		const reader = multiFixture();
		const result = await makeAdapter({ gate: gateOf(false), plugin: hostile.plugin, reader }).findSimilar(
			'notes/alpha.md',
		);

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value.map((match) => match.path)).toEqual(['notes/beta.md', 'notes/gamma.md']);
		expect(result.value[0]?.score).toBeCloseTo(Math.SQRT1_2, 10);
		expect(result.value[1]?.score).toBe(0);
		expect(hostile.accesses()).toBe(0);
		const readPaths = reader.calls.filter((call) => call.method === 'read').map((call) => call.path);
		expect(readPaths).toEqual([
			'.smart-env/multi/notes--alpha.md.ajson',
			'.smart-env/multi/notes--beta.md.ajson',
			'.smart-env/multi/notes--broken.ajson',
			'.smart-env/multi/notes--gamma.md.ajson',
		]);
	});

	it('never compares vectors from different embedding models', async () => {
		const reader = createHiddenVaultReaderFake({
			files: {
				'.smart-env/multi/notes--alpha.md.ajson': JSON.stringify({
					key: 'notes/alpha.md',
					embeddings: { 'model-a': { vec: [1, 0] } },
				}),
				'.smart-env/multi/notes--beta.md.ajson': JSON.stringify({
					key: 'notes/beta.md',
					embeddings: { 'model-b': { vec: [1, 0] } },
				}),
				'.smart-env/multi/notes--gamma.md.ajson': JSON.stringify({
					key: 'notes/gamma.md',
					embeddings: { 'model-a': { vec: [0, 1] } },
				}),
			},
		});
		const result = await makeAdapter({
			gate: gateOf(false),
			plugin: hostilePlugin().plugin,
			reader,
		}).findSimilar('notes/alpha.md');

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		// beta is embedded with another model at the same dimension: excluded.
		expect(result.value.map((match) => match.path)).toEqual(['notes/gamma.md']);
	});

	it('resolves single-file record maps and skips oversized vectors and non-finite components', async () => {
		const reader = createHiddenVaultReaderFake({
			files: {
				'.smart-env/smart_sources.ajson': JSON.stringify({
					'notes/alpha.md': { embeddings: { model: { vec: [1, 0] } } },
					'notes/beta.md': { embeddings: { model: { vec: [1, 1] } } },
					'notes/too-long.md': { embeddings: { model: { vec: [1, 0, 0, 0] } } },
					'notes/not-finite.md': { embeddings: { model: { vec: [Number.NaN, 0] } } },
				}),
				'.smart-env/smart_sources.json': JSON.stringify({
					'notes/gamma.md': { embeddings: { model: { vec: [0, 1] } } },
				}),
			},
		});
		const result = await makeAdapter({
			gate: gateOf(false),
			reader,
			limits: { maxVectorDim: 3 },
		}).findSimilar('notes/alpha.md');

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value.map((match) => match.path)).toEqual(['notes/beta.md', 'notes/gamma.md']);
	});

	it('honors the per-file, file-count and total-byte caps', async () => {
		const files: Record<string, { content: string; size?: number }> = {};
		for (let index = 0; index < 5; index += 1) {
			files[`.smart-env/multi/note-${index}.ajson`] = {
				content: JSON.stringify({
					key: `notes/note-${index}.md`,
					embeddings: { model: { vec: [1, index] } },
				}),
				size: 6,
			};
		}
		files['.smart-env/multi/oversized.ajson'] = {
			content: '{}',
			size: SMART_CONNECTIONS_LIMITS.maxFileBytes + 1,
		};
		files['.smart-env/multi/alpha.ajson'] = {
			content: JSON.stringify({ key: 'notes/alpha.md', embeddings: { model: { vec: [1, 0] } } }),
			size: 6,
		};
		const reader = createHiddenVaultReaderFake({ files });

		const countLimited = await makeAdapter({ gate: gateOf(false), reader, limits: { maxFiles: 2 } }).findSimilar(
			'notes/alpha.md',
		);
		expect(countLimited.ok).toBe(true);
		const readsAfterCount = reader.calls.filter((call) => call.method === 'read');
		expect(readsAfterCount).toHaveLength(2);
		expect(readsAfterCount.map((call) => call.path)).toEqual([
			'.smart-env/multi/alpha.ajson',
			'.smart-env/multi/note-0.ajson',
		]);
		expect(readsAfterCount.some((call) => call.path.endsWith('oversized.ajson'))).toBe(false);

		const byteReader = createHiddenVaultReaderFake({ files });
		const byteLimited = await makeAdapter({
			gate: gateOf(false),
			reader: byteReader,
			limits: { totalBytes: 10, maxFiles: 100 },
		}).findSimilar('notes/note-1.md');
		expect(byteLimited.ok).toBe(false);
		const readsAfterBytes = byteReader.calls.filter((call) => call.method === 'read');
		expect(readsAfterBytes).toHaveLength(1);
		expect(readsAfterBytes[0]?.path).toBe('.smart-env/multi/alpha.ajson');
	});

	it('returns typed unsupported_layout for externalized 4.x layouts without reading binary files', async () => {
		const layouts: HiddenVaultReaderFakeOptions[] = [
			{ files: { '.smart-env/smart_env.json': '{}' } },
			{ files: { '.smart-env/mf_fingerprint.bin': 'binary' } },
			{ folders: ['.smart-env', '.smart-env/smart_sources'] },
		];
		for (const options of layouts) {
			const reader = createHiddenVaultReaderFake(options);
			const result = await makeAdapter({ gate: gateOf(false), reader }).findSimilar(
				'notes/alpha.md',
			);
			expect(result.ok).toBe(false);
			if (!result.ok) expect(result.error.kind).toBe('unsupported_layout');
			expect(reader.calls.every((call) => call.method !== 'read')).toBe(true);
		}
	});

	it('returns typed unavailable for an absent .smart-env or a failing reader without throwing', async () => {
		const absent = await makeAdapter({
			gate: gateOf(false),
			reader: createHiddenVaultReaderFake(),
		}).findSimilar('notes/alpha.md');
		expect(absent.ok).toBe(false);
		if (!absent.ok) expect(absent.error.kind).toBe('unavailable');

		const failingReaders: HiddenVaultReader[] = [
			{
				exists: () => Promise.reject(new Error('exists failed')),
				stat: () => Promise.reject(new Error('stat failed')),
				list: () => Promise.reject(new Error('list failed')),
				read: () => Promise.reject(new Error('read failed')),
			},
			{
				exists: () => Promise.resolve(true),
				stat: () => Promise.resolve(null),
				list: () => Promise.resolve({ files: ['.smart-env/smart_sources.ajson'], folders: [] }),
				read: () => Promise.reject(new Error('read failed')),
			},
		];
		for (const reader of failingReaders) {
			const result = await makeAdapter({ gate: gateOf(false), reader }).findSimilar(
				'notes/alpha.md',
			);
			expect(result.ok).toBe(false);
			if (!result.ok) expect(['unavailable', 'parse']).toContain(result.error.kind);
		}
	});

	it('pins the precedence: gate off skips env, env failure falls back, a working env never reads files', async () => {
		const hostile = hostilePlugin();
		const reader = multiFixture();
		const gateOff = await makeAdapter({ gate: gateOf(false), plugin: hostile.plugin, reader }).findSimilar(
			'notes/alpha.md',
		);
		expect(gateOff.ok).toBe(true);
		expect(hostile.accesses()).toBe(0);

		const noReader = await makeAdapter({ gate: gateOf(false), plugin: hostile.plugin }).findSimilar(
			'notes/alpha.md',
		);
		expect(noReader.ok).toBe(false);
		if (!noReader.ok) expect(noReader.error.kind).toBe('unavailable');
		expect(hostile.accesses()).toBe(0);

		const fallbackReader = multiFixture();
		const envThrows = {
			smart_sources: smartSourcesContainer({
				find_connections: () => {
					throw new Error('env exploded');
				},
			}),
		};
		const fallback = await makeAdapter({
			gate: gateOf(true),
			plugin: { env: envThrows },
			reader: fallbackReader,
		}).findSimilar('notes/alpha.md');
		expect(fallback.ok).toBe(true);
		expect(fallbackReader.calls.filter((call) => call.method === 'read').length).toBeGreaterThan(0);

		const untouchedReader = multiFixture();
		const workingEnv = createSmartConnectionsFakeEnv({
			findConnections: () => [{ path: 'notes/beta.md', score: 0.5 }],
		});
		const direct = await makeAdapter({
			gate: gateOf(true),
			plugin: { env: workingEnv },
			reader: untouchedReader,
		}).findSimilar('notes/alpha.md');
		expect(direct.ok).toBe(true);
		expect(untouchedReader.calls).toEqual([]);

		const bothFail = await makeAdapter({
			gate: gateOf(true),
			plugin: { env: envThrows },
			reader: createHiddenVaultReaderFake(),
		}).findSimilar('notes/alpha.md');
		expect(bothFail.ok).toBe(false);
	});

	it('keeps the reader surface read-only: no write method and only exists/stat/list/read in the log', async () => {
		const reader = multiFixture();
		await makeAdapter({ gate: gateOf(false), reader }).findSimilar('notes/alpha.md');
		expect('write' in reader).toBe(false);
		expect('mkdir' in reader).toBe(false);
		expect('remove' in reader).toBe(false);
		const methods = new Set(reader.calls.map((call) => call.method));
		for (const method of methods) expect(['exists', 'stat', 'list', 'read']).toContain(method);
	});
});
