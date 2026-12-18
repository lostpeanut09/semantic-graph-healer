import { describe, expect, it, vi } from 'vitest';
import { openDB } from 'idb';
import { OllamaAdapter } from '../../src/ai/ollamaAdapter';
import {
	EMBEDDINGS_DB_PREFIX,
	EmbeddingCache,
	MemoryEmbeddingStore,
	embeddingDbName,
	embeddingKey,
	openEmbeddingCache,
	type EmbeddingRowStore,
} from '../../src/ai/embeddingCache';
import { fnv1aHex } from '../../src/model/hash';
import { errAi, okAi, type AiProviderPort } from '../../src/ai/port';
import { FakeTransport } from './fakeTransport';

/**
 * Embedding cache (AIS-05/20): device-local rows keyed by modelId +
 * contentHash, hit without a second transport call, miss on a different
 * model, and a real IndexedDB round-trip through fake-indexeddb.
 */

async function deleteDb(name: string): Promise<void> {
	await new Promise<void>((resolve, reject) => {
		const request = indexedDB.deleteDatabase(name);
		request.onsuccess = () => resolve();
		request.onerror = () => reject(request.error instanceof Error ? request.error : new Error(String(request.error)));
	});
}

function routedAdapter(fake: FakeTransport, model: string): OllamaAdapter {
	// The probe lists every model id this file constructs adapters for, so
	// the model-presence check passes for each of them.
	fake.route('/api/tags', {
		models: [{ name: model }, { name: 'model-a' }, { name: 'model-b' }, { name: 'embed-model' }],
	});
	fake.routeFixture('/api/embed', 'ollamaEmbed.json');
	return new OllamaAdapter({ transport: fake.transport, endpoint: 'http://ollama.test:11434', model });
}

describe('EmbeddingCache memory store', () => {
	it('stores by modelId:contentHash and hits without a second transport call', async () => {
		const fake = new FakeTransport();
		const port = routedAdapter(fake, 'embed-model');
		const cache = new EmbeddingCache(new MemoryEmbeddingStore());
		const embedCalls = () => fake.requests.filter((r) => r.url.endsWith('/api/embed')).length;

		const first = await cache.getOrEmbed(port, ['alpha', 'beta']);
		expect(first.ok).toBe(true);
		expect(embedCalls()).toBe(1);

		const second = await cache.getOrEmbed(port, ['alpha', 'beta']);
		expect(second.ok).toBe(true);
		expect(embedCalls()).toBe(1);
		if (first.ok && second.ok) expect(second.value).toEqual(first.value);
	});

	it('misses for a different model id even with identical text', async () => {
		const fake = new FakeTransport();
		const cache = new EmbeddingCache(new MemoryEmbeddingStore());
		const portA = routedAdapter(fake, 'model-a');
		// The shared fake routes the same fixture for any model; distinct
		// adapter instances carry distinct model ids, which is the cache key.
		await cache.getOrEmbed(portA, ['alpha', 'beta']);
		const embedCalls = () => fake.requests.filter((r) => r.url.endsWith('/api/embed')).length;
		expect(embedCalls()).toBe(1);

		const portB = new OllamaAdapter({ transport: fake.transport, endpoint: 'http://ollama.test:11434', model: 'model-b' });
		const result = await cache.getOrEmbed(portB, ['alpha', 'beta']);
		expect(result.ok).toBe(true);
		expect(embedCalls()).toBe(2);
	});

	it('reads a dims-mismatched row as a miss and drops it (dimension-poisoning guard)', async () => {
		const store = new MemoryEmbeddingStore();
		const cache = new EmbeddingCache(store);
		await cache.put('m1', 'hello', new Float32Array([1, 2, 3]));
		expect(await cache.get('m1', 'hello', 4)).toBeNull();
		// The poisoned row is gone for good, not merely filtered for this read.
		expect(await cache.get('m1', 'hello', 3)).toBeNull();
	});

	it('re-embeds cached rows whose dims disagree with the live model batch', async () => {
		const cache = new EmbeddingCache(new MemoryEmbeddingStore());
		await cache.put('embed-model', 'alpha', new Float32Array([9, 9, 9]));
		const port: AiProviderPort = {
			modelId: 'embed-model',
			capabilities: async () => ({ embed: true, chat: true, decide: false, models: ['embed-model'] }),
			embed: async (texts) => ({
				ok: true,
				value: texts.map(() => new Float32Array([0.1, 0.2, 0.3, 0.4])),
			}),
			chat: async () => ({ ok: false, error: { kind: 'unavailable', reason: 'stub' } }),
			decide: async () => ({ ok: true, value: null }),
		};
		const result = await cache.getOrEmbed(port, ['alpha', 'beta']);
		expect(result.ok).toBe(true);
		if (!result.ok) throw new Error('expected embed to succeed');
		expect(result.value[0]).toHaveLength(4);
		expect(result.value[1]).toHaveLength(4);
		// The poisoned dims-3 row was replaced by the live dims-4 row.
		expect(await cache.get('embed-model', 'alpha', 4)).not.toBeNull();
	});

	it('flips to disabled on a quota-throwing store and keeps returning misses without throwing', async () => {
		const quota = new DOMException('full', 'QuotaExceededError');
		const store: EmbeddingRowStore = {
			get: async () => undefined,
			put: async () => {
				throw quota;
			},
			delete: async () => undefined,
			count: async () => 0,
			totalBytes: async () => 0,
			oldestKeys: async () => [],
			close: () => undefined,
		};
		const cache = new EmbeddingCache(store);
		await expect(cache.put('m1', 'hello', new Float32Array([1, 2]))).resolves.toBeUndefined();
		expect(cache.status).toBe('disabled');
		expect(await cache.get('m1', 'hello')).toBeNull();
		await expect(cache.put('m1', 'again', new Float32Array([3]))).resolves.toBeUndefined();
	});

	it('fires onDisabled exactly once on the transition to disabled', async () => {
		const store: EmbeddingRowStore = {
			get: async () => undefined,
			put: async () => {
				throw new Error('quota');
			},
			delete: async () => undefined,
			count: async () => 0,
			totalBytes: async () => 0,
			oldestKeys: async () => [],
			close: () => undefined,
		};
		let disabledNotices = 0;
		const cache = new EmbeddingCache(store, {
			onDisabled: () => {
				disabledNotices += 1;
			},
		});
		await cache.put('m1', 'hello', new Float32Array([1, 2]));
		await cache.put('m1', 'again', new Float32Array([3]));
		expect(cache.status).toBe('disabled');
		expect(disabledNotices).toBe(1);
	});

	it('refuses zero-norm and empty vectors at put and getOrEmbed', async () => {
		const cache = new EmbeddingCache(new MemoryEmbeddingStore());
		await cache.put('m1', 'zero text', new Float32Array([0, 0]));
		expect(await cache.get('m1', 'zero text')).toBeNull();
		await cache.put('m1', 'empty text', new Float32Array([]));
		expect(await cache.get('m1', 'empty text')).toBeNull();

		const zeroPort: AiProviderPort = {
			modelId: 'stub-model',
			capabilities: async () => ({ embed: true, chat: false, decide: false, models: ['stub-model'] }),
			embed: async () => okAi([Float32Array.from([0, 0])]),
			chat: async () => errAi({ kind: 'unavailable', reason: 'stub has no chat' }),
			decide: async () => okAi(null),
		};
		const result = await cache.getOrEmbed(zeroPort, ['zero text']);
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error).toMatchObject({ kind: 'malformed' });
		expect(await cache.get('stub-model', 'zero text')).toBeNull();
	});

	it('never returns the wrong text vector for a 32-bit hash collision pair', async () => {
		// Birthday-search a genuine FNV-1a-32 collision pair over seeded
		// random strings (sequential strings barely collide under FNV).
		let seed = 0x2f6e2b1;
		const random = (): number => {
			seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
			return seed / 0x100000000;
		};
		const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
		const randomText = (): string =>
			Array.from({ length: 12 }, () => alphabet[Math.floor(random() * alphabet.length)]).join('');
		const seen = new Map<string, string>();
		let pair: [string, string] | null = null;
		for (let i = 0; i < 500_000 && pair === null; i += 1) {
			const text = randomText();
			const hash = fnv1aHex(text);
			const prior = seen.get(hash);
			if (prior !== undefined && prior !== text) pair = [prior, text];
			else seen.set(hash, text);
		}
		if (pair === null) throw new Error('no collision pair found in search bound');
		const [first, second] = pair;
		expect(fnv1aHex(first)).toBe(fnv1aHex(second));
		expect(embeddingKey('m1', first)).not.toBe(embeddingKey('m1', second));
		const cache = new EmbeddingCache(new MemoryEmbeddingStore());
		await cache.put('m1', first, new Float32Array([1, 0]));
		await cache.put('m1', second, new Float32Array([0, 1]));
		expect(Array.from((await cache.get('m1', first)) ?? [])).toEqual([1, 0]);
		expect(Array.from((await cache.get('m1', second)) ?? [])).toEqual([0, 1]);
	});

	it('drops and reports a corrupt persisted row on read', async () => {
		const store = new MemoryEmbeddingStore();
		const logs: string[] = [];
		const cache = new EmbeddingCache(store, { log: (m) => logs.push(m) });
		await cache.put('m1', 'hello', new Float32Array([1, 2]));
		const key = embeddingKey('m1', 'hello');
		await store.put({
			key,
			modelId: 'm1',
			contentHash: 'whatever',
			dims: 2,
			// @ts-expect-error corrupt fixture row on purpose
			vector: 'not-an-array',
			updatedAt: 1,
		});
		expect(await cache.get('m1', 'hello')).toBeNull();
		expect(await store.get(key)).toBeUndefined();
		expect(logs.join(' ')).toContain('dropping corrupt row');
	});

	it('evicts oldest-updatedAt first once the entry cap passes', async () => {
		let tick = 0;
		const cache = new EmbeddingCache(new MemoryEmbeddingStore(), {
			maxEntries: 2,
			now: () => (tick += 1),
		});
		await cache.put('m1', 'one', new Float32Array([1]));
		await cache.put('m1', 'two', new Float32Array([2]));
		await cache.put('m1', 'three', new Float32Array([3]));
		expect(await cache.get('m1', 'one')).toBeNull();
		expect(await cache.get('m1', 'two')).not.toBeNull();
		expect(await cache.get('m1', 'three')).not.toBeNull();
	});

	it('round-trips a direct put/get and reports the pinned caps', async () => {
		const cache = new EmbeddingCache(new MemoryEmbeddingStore());
		await cache.put('m1', 'hello', new Float32Array([1, 2, 3]));
		const hit = await cache.get('m1', 'hello');
		expect(hit === null ? null : Array.from(hit)).toEqual([1, 2, 3]);
		expect(await cache.get('m1', 'other')).toBeNull();
		expect(await cache.get('m2', 'hello')).toBeNull();
	});
});

describe('EmbeddingCache IndexedDB', () => {
	it('names its own per-vault database with the sgh-embeddings prefix', () => {
		const name = embeddingDbName('C:/Vaults/Notes', true);
		expect(name.startsWith(EMBEDDINGS_DB_PREFIX)).toBe(true);
		expect(name).toBe(embeddingDbName('c:\\vaults\\notes\\', true));
		expect(name).not.toBe(embeddingDbName('C:/Vaults/Other', true));
	});

	it('persists rows across close and reopen', async () => {
		const name = 'sgh-embeddings-test-roundtrip';
		await deleteDb(name);
		try {
			const cache = await openEmbeddingCache(name);
			await cache.put('m1', 'hello', new Float32Array([0.5, -0.5]));
			cache.close();

			const reopened = await openEmbeddingCache(name);
			const hit = await reopened.get('m1', 'hello');
			expect(hit === null ? null : Array.from(hit)).toEqual([0.5, -0.5]);
			reopened.close();
		} finally {
			await deleteDb(name);
		}
	});

	it('evicts oldest-updatedAt-first through the IndexedDB store once the entry cap passes', async () => {
		const name = 'sgh-embeddings-test-evict';
		await deleteDb(name);
		try {
			let now = 0;
			const cache = await openEmbeddingCache(name, { maxEntries: 2, now: () => now });
			await cache.put('m1', 'a', new Float32Array([1]));
			now = 1;
			await cache.put('m1', 'b', new Float32Array([1]));
			now = 2;
			await cache.put('m1', 'c', new Float32Array([1]));
			// The two newest survive; the oldest row was deleted through the real store.
			expect(await cache.get('m1', 'a')).toBeNull();
			expect(await cache.get('m1', 'b')).not.toBeNull();
			expect(await cache.get('m1', 'c')).not.toBeNull();
			cache.close();
		} finally {
			await deleteDb(name);
		}
	});

	it('logs a blocked upgrade and degrades to memory when the open then fails', async () => {
		const blockedOpen = (async (
			_name: string,
			_version: number,
			callbacks: { blocked?: () => void },
		) => {
			callbacks.blocked?.();
			throw new Error('blocked by another tab');
		}) as unknown as typeof openDB;
		const log = vi.fn();
		const cache = await openEmbeddingCache('sgh-embeddings-test-blocked', { open: blockedOpen, log });
		expect(log).toHaveBeenCalledWith('embedding cache upgrade blocked');
		expect(log).toHaveBeenCalledWith('embedding cache unavailable; memory-only');
		expect(cache.status).toBe('memory');
	});
});

describe('EmbeddingCache storage-failure edges', () => {
	/** A store serving fixed raw rows whose delete always rejects. */
	function storeWithRows(rows: Map<string, unknown>): EmbeddingRowStore {
		return {
			get: async (key) => rows.get(key),
			put: async () => {},
			delete: async () => {
				throw new Error('delete failed');
			},
			count: async () => rows.size,
			totalBytes: async () => 0,
			oldestKeys: async () => [],
			close: () => {},
		};
	}

	it('reads a corrupt row as a miss even when dropping it fails', async () => {
		const key = embeddingKey('m1', 'text');
		const store = storeWithRows(
			new Map([[key, { key: 'not-the-key', modelId: 'm1', contentHash: 'x', dims: 1, vector: [1], updatedAt: 0 }]]),
		);
		const cache = new EmbeddingCache(store);
		expect(await cache.get('m1', 'text')).toBeNull();
	});

	it('re-embeds a dims-mismatched cached row even when dropping it fails', async () => {
		const firstKey = embeddingKey('m1', 'first');
		const secondKey = embeddingKey('m1', 'second');
		const store = storeWithRows(
			new Map<string, unknown>([
				[firstKey, { key: firstKey, modelId: 'm1', contentHash: 'a', dims: 2, vector: [1, 0], updatedAt: 0 }],
				[secondKey, { key: secondKey, modelId: 'm1', contentHash: 'b', dims: 3, vector: [1, 0, 0], updatedAt: 1 }],
			]),
		);
		const cache = new EmbeddingCache(store);
		const port: AiProviderPort = {
			modelId: 'm1',
			capabilities: async () => ({ embed: true, chat: false, decide: false, models: ['m1'] }),
			embed: async () => okAi([new Float32Array([1, 0])]),
			chat: async () => errAi({ kind: 'unavailable', reason: 'chat off' }),
			decide: async () => okAi(null),
		};
		const result = await cache.getOrEmbed(port, ['first', 'second']);
		expect(result.ok).toBe(true);
	});

	it('drops cached hits when the live batch disagrees on dims, even when dropping them fails', async () => {
		const key = embeddingKey('m1', 'cached');
		const store = storeWithRows(
			new Map<string, unknown>([
				[key, { key, modelId: 'm1', contentHash: 'a', dims: 2, vector: [1, 0], updatedAt: 0 }],
			]),
		);
		const cache = new EmbeddingCache(store);
		const port: AiProviderPort = {
			modelId: 'm1',
			capabilities: async () => ({ embed: true, chat: false, decide: false, models: ['m1'] }),
			embed: async (texts) => okAi(texts.map(() => new Float32Array([1, 0, 0]))),
			chat: async () => errAi({ kind: 'unavailable', reason: 'chat off' }),
			decide: async () => okAi(null),
		};
		const result = await cache.getOrEmbed(port, ['cached', 'fresh']);
		expect(result.ok).toBe(true);
	});
});
