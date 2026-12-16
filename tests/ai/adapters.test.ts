import { describe, expect, it, vi } from 'vitest';
import { OllamaAdapter } from '../../src/ai/ollamaAdapter';
import { FakeTransport, loadAiFixture } from './fakeTransport';

/**
 * Ollama adapter over the injected transport (10-01 harness): recorded
 * fixtures only, never live network. Pins the two wire rules that break
 * silently in production: chat always carries `stream:false` and embeddings
 * always use the batch `/api/embed` path (never deprecated `/api/embeddings`).
 */

const ENDPOINT = 'http://ollama.test:11434';

function routedFake(): FakeTransport {
	const fake = new FakeTransport();
	fake.route('/api/tags', { models: [{ name: 'test-model' }] });
	fake.routeFixture('/api/embed', 'ollamaEmbed.json');
	fake.routeFixture('/api/chat', 'ollamaChat.json');
	return fake;
}

function makeAdapter(fake: FakeTransport, overrides: Partial<ConstructorParameters<typeof OllamaAdapter>[0]> = {}): OllamaAdapter {
	return new OllamaAdapter({
		transport: fake.transport,
		endpoint: ENDPOINT,
		model: 'test-model',
		...overrides,
	});
}

describe('OllamaAdapter embed', () => {
	it('returns per-text vectors using /api/embed exactly, with the batch input in the body', async () => {
		const fake = routedFake();
		const adapter = makeAdapter(fake);
		const result = await adapter.embed(['first note', 'second note']);
		expect(result.ok).toBe(true);
		if (!result.ok) throw new Error('expected embed to succeed');
		expect(result.value).toHaveLength(2);
		const firstVector = Array.from(result.value[0] ?? []);
		expect(firstVector).toHaveLength(4);
		[0.0112, -0.0234, 0.0451, 0.0087].forEach((expected, i) => {
			expect(firstVector[i]).toBeCloseTo(expected, 6);
		});

		const embedReqs = fake.requests.filter((r) => r.url.includes('/api/embed'));
		expect(embedReqs).toHaveLength(1);
		expect(fake.requests.some((r) => r.url.includes('/api/embeddings'))).toBe(false);
		const body = embedReqs[0]?.parsedBody as { model?: string; input?: string[] };
		expect(body.model).toBe('test-model');
		expect(body.input).toEqual(['first note', 'second note']);
	});

	it('probes capabilities via GET /api/tags and reports the model list', async () => {
		const fake = routedFake();
		const adapter = makeAdapter(fake);
		const caps = await adapter.capabilities();
		expect(caps.embed).toBe(true);
		expect(caps.chat).toBe(true);
		expect(caps.decide).toBe(false);
		expect(caps.models).toEqual(['test-model']);
		expect(fake.requests[0]?.method).toBe('GET');
		expect(fake.requests[0]?.url).toBe(`${ENDPOINT}/api/tags`);
	});
});

describe('OllamaAdapter chat', () => {
	it('always sends stream:false and normalizes text, model and token counts', async () => {
		const fake = routedFake();
		const adapter = makeAdapter(fake);
		const result = await adapter.chat({ prompt: 'Judge this finding as data.' });
		expect(result.ok).toBe(true);
		if (!result.ok) throw new Error('expected chat to succeed');
		expect(result.value.text).toContain('WINNER: [[Home]]');
		expect(result.value.model).toBe('gemma4');
		expect(result.value.promptTokens).toBe(128);
		expect(result.value.completionTokens).toBe(37);

		const chatReqs = fake.requests.filter((r) => r.url.includes('/api/chat'));
		expect(chatReqs).toHaveLength(1);
		const body = chatReqs[0]?.parsedBody as { model?: string; stream?: boolean };
		expect(body.stream).toBe(false);
		expect(body.model).toBe('test-model');
	});

	it('sends Authorization only from the injected keychain dep, and never when it is absent', async () => {
		const fake = routedFake();
		const withKey = makeAdapter(fake, {
			apiKeySecretId: 'ai-provider-key',
			getApiKey: async () => 'secret-from-keychain',
		});
		await withKey.chat({ prompt: 'x' });
		const authed = fake.requests.find((r) => r.url.includes('/api/chat'));
		expect(authed?.headers?.['Authorization']).toBe('Bearer secret-from-keychain');

		const fake2 = routedFake();
		const withoutKey = makeAdapter(fake2, { apiKeySecretId: 'ai-provider-key', getApiKey: async () => null });
		await withoutKey.chat({ prompt: 'x' });
		const plain = fake2.requests.find((r) => r.url.includes('/api/chat'));
		expect(plain?.headers?.['Authorization']).toBeUndefined();
	});

	it('decide abstains with ok(null) on this route family without any transport call', async () => {
		const fake = routedFake();
		const adapter = makeAdapter(fake);
		const result = await adapter.decide({ state: 's', questions: {} });
		expect(result).toEqual({ ok: true, value: null });
		expect(fake.requests).toHaveLength(0);
	});

	it('maps a non-2xx provider response to a typed http error without leaking key material', async () => {
		const fake = new FakeTransport();
		fake.route('/api/tags', { models: [{ name: 'test-model' }] });
		fake.route('/api/chat', { error: 'boom' }, 503);
		const adapter = makeAdapter(fake, {
			apiKeySecretId: 'ai-provider-key',
			getApiKey: async () => 'secret-from-keychain',
		});
		const result = await adapter.chat({ prompt: 'x' });
		expect(result.ok).toBe(false);
		if (result.ok) throw new Error('expected chat to fail');
		expect(result.error.kind).toBe('http');
		expect(JSON.stringify(result.error)).not.toContain('secret-from-keychain');
	});

	it('keeps the recorded chat shape visible to the tribunal parser', async () => {
		const fixture = loadAiFixture('ollamaChat.json') as { message: { content: string } };
		expect(fixture.message.content).toContain('WINNER: [[Home]]');
		expect(vi).toBeTypeOf('object');
	});
});

describe('OllamaAdapter degraded probe', () => {
	it('capabilities against a throwing transport resolves typed-unavailable and never rejects', async () => {
		const adapter = new OllamaAdapter({
			transport: async () => {
				throw new Error('connection refused');
			},
			endpoint: ENDPOINT,
			model: 'test-model',
		});
		const caps = await adapter.capabilities();
		expect(caps.embed).toBe(false);
		expect(caps.chat).toBe(false);
		expect(caps.decide).toBe(false);
		expect(caps.reason).toContain('unavailable');
	});

	it('embed/chat after a failed probe return typed errs without issuing embed/chat requests', async () => {
		const fake = new FakeTransport();
		// No routes at all: the /api/tags probe throws inside the transport.
		const adapter = makeAdapter(fake);
		const caps = await adapter.capabilities();
		expect(caps.chat).toBe(false);
		fake.requests.length = 0;

		const chat = await adapter.chat({ prompt: 'x' });
		const embed = await adapter.embed(['hello']);
		expect(chat.ok).toBe(false);
		expect(embed.ok).toBe(false);
		if (!chat.ok) expect(chat.error.kind).toBe('unavailable');
		if (!embed.ok) expect(embed.error.kind).toBe('unavailable');
		const workRequests = fake.requests.filter(
			(r) => r.url.endsWith('/api/chat') || r.url.endsWith('/api/embed'),
		);
		expect(workRequests).toHaveLength(0);
	});

	it('a malformed chat body maps to a typed malformed error, never a throw', async () => {
		const fake = new FakeTransport();
		fake.route('/api/tags', { models: [{ name: 'test-model' }] });
		fake.route('/api/chat', { bogus: true });
		const adapter = makeAdapter(fake);
		const result = await adapter.chat({ prompt: 'x' });
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.error.kind).toBe('malformed');
	});

	it('a malformed probe payload reports the malformed reason, never a throw', async () => {
		const fake = new FakeTransport();
		fake.route('/api/tags', { models: [{ name: 42 }] });
		const adapter = makeAdapter(fake);
		const caps = await adapter.capabilities();
		expect(caps.chat).toBe(false);
		expect(caps.reason).toBe('malformed provider response');
	});
});
