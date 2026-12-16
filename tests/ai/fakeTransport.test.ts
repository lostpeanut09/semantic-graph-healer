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
