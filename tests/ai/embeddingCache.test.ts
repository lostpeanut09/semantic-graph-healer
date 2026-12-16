import { describe, expect, it } from 'vitest';
import { OllamaAdapter } from '../../src/ai/ollamaAdapter';
import {
	EMBEDDINGS_DB_PREFIX,
	EmbeddingCache,
	MemoryEmbeddingStore,
	embeddingDbName,
	openEmbeddingCache,
} from '../../src/ai/embeddingCache';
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
	fake.route('/api/tags', { models: [{ name: model }] });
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
});
