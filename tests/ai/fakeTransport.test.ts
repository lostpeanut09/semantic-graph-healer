import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { FakeTransport, createVaultReadSpy, loadAiFixture } from './fakeTransport';

describe('FakeTransport replay', () => {
	it('replays the recorded response registered for a URL substring', async () => {
		const transport = new FakeTransport();
		transport.routeFixture('/api/chat', 'ollamaChat.json');

		const result = await transport.transport({
			url: 'http://localhost:11434/api/chat',
			method: 'POST',
			body: JSON.stringify({ model: 'gemma4', messages: [], stream: false }),
		});

		expect(result.status).toBe(200);
		expect(result.json).toEqual(loadAiFixture('ollamaChat.json'));
	});

	it('records every request with its parsed JSON body', async () => {
		const transport = new FakeTransport();
		transport.routeFixture('/api/chat', 'ollamaChat.json');

		await transport.transport({
			url: 'http://localhost:11434/api/chat',
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ model: 'gemma4', messages: [{ role: 'user', content: 'hi' }], stream: false }),
		});

		expect(transport.requests).toHaveLength(1);
		const recorded = transport.requests[0] as (typeof transport.requests)[number];
		expect(recorded.url).toContain('/api/chat');
		expect(recorded.method).toBe('POST');
		expect(recorded.headers).toEqual({ 'Content-Type': 'application/json' });
		expect(recorded.parsedBody).toMatchObject({ stream: false });
	});

	it('rejects loudly naming the URL when no route matches', async () => {
		const transport = new FakeTransport();

		await expect(
			transport.transport({ url: 'http://localhost:11434/api/embed', method: 'POST', body: '{}' }),
		).rejects.toThrow(/api\/embed/);
	});

	it('keeps a deferred route pending until released', async () => {
		const transport = new FakeTransport();
		const deferred = transport.deferRoute('/api/chat');

		let settled = false;
		const pending = transport
			.transport({ url: 'http://localhost:11434/api/chat', method: 'POST', body: '{}' })
			.then((r) => {
				settled = true;
				return r;
			});

		await Promise.resolve();
		expect(settled).toBe(false);

		deferred.release(loadAiFixture('ollamaChat.json'));
		const result = await pending;
		expect(settled).toBe(true);
		expect(result.json).toEqual(loadAiFixture('ollamaChat.json'));
	});

	it('supports custom routes for malformed payloads', async () => {
		const transport = new FakeTransport();
		transport.route('/api/chat', { garbage: true }, 200);

		const result = await transport.transport({ url: 'http://x/api/chat', method: 'POST', body: '{}' });
		expect(result.json).toEqual({ garbage: true });
	});
});

describe('vault-read spy', () => {
	it('counts cachedRead and read calls per path', async () => {
		const spy = createVaultReadSpy({
			cachedRead: async (path: string) => `cached:${path}`,
			read: async (path: string) => `read:${path}`,
		});

		await spy.cachedRead('a.md');
		await spy.cachedRead('a.md');
		await spy.read('b.md');

		expect(spy.countFor('a.md')).toBe(2);
		expect(spy.countFor('b.md')).toBe(1);
		expect(spy.countFor('never.md')).toBe(0);
		expect(spy.totalReads()).toBe(3);
		expect(spy.readPaths()).toEqual(['a.md', 'b.md']);
	});
});

function collectKeys(value: unknown, into = new Set<string>()): Set<string> {
	if (Array.isArray(value)) {
		for (const item of value) collectKeys(item, into);
	} else if (value !== null && typeof value === 'object') {
		for (const [key, nested] of Object.entries(value)) {
			into.add(key);
			collectKeys(nested, into);
		}
	}
	return into;
}

describe('fixture shape contracts', () => {
	it('ollamaEmbed carries embeddings arrays and no deprecated-path marker exists in the fixtures', () => {
		const fixture = loadAiFixture('ollamaEmbed.json') as { embeddings: unknown };
		expect(Array.isArray(fixture.embeddings)).toBe(true);
		const vectors = fixture.embeddings as unknown[];
		expect(vectors.length).toBeGreaterThan(0);
		for (const vector of vectors) {
			expect(Array.isArray(vector)).toBe(true);
			for (const n of vector as unknown[]) expect(typeof n).toBe('number');
		}

		const deprecatedPath = ['/api/', 'embeddings'].join('');
		for (const name of readdirSync('tests/fixtures/ai')) {
			expect(name).not.toContain(deprecatedPath);
			const raw = readFileSync(`tests/fixtures/ai/${name}`, 'utf8');
			expect(raw).not.toContain(deprecatedPath);
		}
	});

	it('ollamaChatStreamed.txt does not parse as a single JSON document', () => {
		const raw = readFileSync('tests/fixtures/ai/ollamaChatStreamed.txt', 'utf8');
		expect(() => JSON.parse(raw) as unknown).toThrow();
		const lines = raw.trim().split('\n').filter(Boolean);
		expect(lines.length).toBeGreaterThan(1);
		for (const line of lines) expect(() => JSON.parse(line) as unknown).not.toThrow();
	});

	it('rizzoAbstain carries an abstention status and no probability-bearing fields', () => {
		const abstain = loadAiFixture('rizzoAbstain.json') as { status: string };
		const systemone = loadAiFixture('rizzoSystemone.json');
		expect(abstain.status).toBe('insufficient_evidence');

		const probabilityFields = ['probabilities', 'noul', 'confidence'];
		for (const field of probabilityFields) {
			expect(collectKeys(systemone).has(field)).toBe(true);
			expect(collectKeys(abstain).has(field)).toBe(false);
		}
	});
});

describe('network isolation', () => {
	it('replaying every fixture through FakeTransport makes zero fetch calls', async () => {
		const fetchSpy = vi.fn((): never => {
			throw new Error('live network is forbidden in tests');
		});
		vi.stubGlobal('fetch', fetchSpy);
		try {
			const transport = new FakeTransport();
			const names = readdirSync('tests/fixtures/ai').filter(
				(f) => f.endsWith('.json') || f.endsWith('.txt'),
			);
			expect(names.length).toBeGreaterThan(0);
			for (const name of names) {
				if (name.endsWith('.json')) {
					transport.routeFixture(`/${name}`, name);
				} else {
					const lines = readFileSync(`tests/fixtures/ai/${name}`, 'utf8')
						.trim()
						.split('\n')
						.filter(Boolean)
						.map((line) => JSON.parse(line) as unknown);
					transport.route(`/${name}`, lines[0]);
				}
				const result = await transport.transport({
					url: `http://fixture.invalid/${name}`,
					method: 'POST',
					body: '{}',
				});
				expect(result.status).toBe(200);
				expect(result.json).toBeDefined();
			}
			expect(fetchSpy).not.toHaveBeenCalled();
		} finally {
			vi.unstubAllGlobals();
		}
	});
});
