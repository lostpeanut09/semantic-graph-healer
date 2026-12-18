import { describe, expect, it, vi } from 'vitest';
import { OllamaAdapter } from '../../src/ai/ollamaAdapter';
import { OpenAiAdapter } from '../../src/ai/openAiAdapter';
import { DisabledAiPort } from '../../src/ai/port';
import {
	buildEmbedPort,
	buildFamilyPort,
	buildSecondaryPort,
	buildTribunalPorts,
} from '../../src/ai/providerFactory';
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

const OA_ENDPOINT = 'http://localai.test:8080';

function routedOpenAiFake(): FakeTransport {
	const fake = new FakeTransport();
	fake.route('/v1/models', { data: [{ id: 'test-model' }] });
	fake.routeFixture('/v1/embeddings', 'openAiEmbed.json');
	fake.routeFixture('/v1/chat/completions', 'openAiChat.json');
	return fake;
}

function makeOpenAiAdapter(
	fake: FakeTransport,
	overrides: Partial<ConstructorParameters<typeof OpenAiAdapter>[0]> = {},
): OpenAiAdapter {
	return new OpenAiAdapter({
		transport: fake.transport,
		endpoint: OA_ENDPOINT,
		model: 'test-model',
		...overrides,
	});
}

describe('vector integrity (malformed batches)', () => {
	it('openai duplicate or out-of-range indices are malformed, never misaligned vectors', async () => {
		for (const indices of [[0, 0], [1, 2], [-1, 0]]) {
			const fake = new FakeTransport();
			fake.route('/v1/models', { data: [{ id: 'test-model' }] });
			fake.route('/v1/embeddings', {
				data: indices.map((index, i) => ({ embedding: i === 0 ? [1, 0] : [0, 1], index })),
			});
			const adapter = makeOpenAiAdapter(fake);
			const result = await adapter.embed(['first note', 'second note']);
			expect(result.ok).toBe(false);
			if (!result.ok) expect(result.error).toMatchObject({ kind: 'malformed' });
		}
	});

	it('ollama empty and mixed-dimension vectors are malformed', async () => {
		for (const embeddings of [[[], [1, 0]], [[1, 0], [1, 0, 0]]]) {
			const fake = new FakeTransport();
			fake.route('/api/tags', { models: [{ name: 'test-model' }] });
			fake.route('/api/embed', { embeddings });
			const adapter = makeAdapter(fake);
			const result = await adapter.embed(['first note', 'second note']);
			expect(result.ok).toBe(false);
			if (!result.ok) expect(result.error).toMatchObject({ kind: 'malformed' });
		}
	});
});

describe('OpenAiAdapter embed', () => {
	it('posts to /v1/embeddings and returns vectors by index order', async () => {
		const fake = routedOpenAiFake();
		const adapter = makeOpenAiAdapter(fake);
		const result = await adapter.embed(['first note', 'second note']);
		expect(result.ok).toBe(true);
		if (!result.ok) throw new Error('expected embed to succeed');
		expect(result.value).toHaveLength(2);
		expect(Array.from(result.value[0] ?? [])).toHaveLength(4);
		[0.0112, -0.0234, 0.0451, 0.0087].forEach((expected, i) => {
			expect(Array.from(result.value[0] ?? [])[i]).toBeCloseTo(expected, 6);
		});

		const embedReqs = fake.requests.filter((r) => r.url.includes('/v1/embeddings'));
		expect(embedReqs).toHaveLength(1);
		const body = embedReqs[0]?.parsedBody as { model?: string; input?: string[] };
		expect(body.model).toBe('test-model');
		expect(body.input).toEqual(['first note', 'second note']);
	});

	it('normalizes a shuffled-index response back into input order', async () => {
		const fake = new FakeTransport();
		fake.route('/v1/models', { data: [{ id: 'test-model' }] });
		fake.route('/v1/embeddings', {
			data: [
				{ embedding: [9, 9], index: 1 },
				{ embedding: [1, 1], index: 0 },
			],
		});
		const adapter = makeOpenAiAdapter(fake);
		const result = await adapter.embed(['a', 'b']);
		expect(result.ok).toBe(true);
		if (!result.ok) throw new Error('expected embed to succeed');
		expect(Array.from(result.value[0] ?? [])).toEqual([1, 1]);
		expect(Array.from(result.value[1] ?? [])).toEqual([9, 9]);
	});
});

describe('OpenAiAdapter chat and probe', () => {
	it('posts to /v1/chat/completions and normalizes content with usage token sums', async () => {
		const fake = routedOpenAiFake();
		const adapter = makeOpenAiAdapter(fake);
		const result = await adapter.chat({ prompt: 'Judge this finding as data.' });
		expect(result.ok).toBe(true);
		if (!result.ok) throw new Error('expected chat to succeed');
		expect(result.value.text).toContain('WINNER: [[Home]]');
		expect(result.value.model).toBe('gpt-fixture');
		expect(result.value.promptTokens).toBe(128);
		expect(result.value.completionTokens).toBe(37);

		const chatReqs = fake.requests.filter((r) => r.url.includes('/v1/chat/completions'));
		expect(chatReqs).toHaveLength(1);
		const body = chatReqs[0]?.parsedBody as {
			model?: string;
			messages?: { role: string; content: string }[];
		};
		expect(body.model).toBe('test-model');
		expect(body.messages).toEqual([{ role: 'user', content: 'Judge this finding as data.' }]);
	});

	it('probes capabilities via GET /v1/models and reports the model list', async () => {
		const fake = routedOpenAiFake();
		const adapter = makeOpenAiAdapter(fake);
		const caps = await adapter.capabilities();
		expect(caps.embed).toBe(true);
		expect(caps.chat).toBe(true);
		expect(caps.decide).toBe(false);
		expect(caps.models).toEqual(['test-model']);
		expect(fake.requests[0]?.method).toBe('GET');
		expect(fake.requests[0]?.url).toBe(`${OA_ENDPOINT}/v1/models`);
	});

	it('a 500 probe yields false capabilities and no follow-up embed/chat request', async () => {
		const fake = new FakeTransport();
		fake.route('/v1/models', { error: 'boom' }, 500);
		const adapter = makeOpenAiAdapter(fake);
		const caps = await adapter.capabilities();
		expect(caps.embed).toBe(false);
		expect(caps.chat).toBe(false);
		expect(caps.reason).toContain('unavailable');
		fake.requests.length = 0;
		const chat = await adapter.chat({ prompt: 'x' });
		const embed = await adapter.embed(['hello']);
		expect(chat.ok).toBe(false);
		expect(embed.ok).toBe(false);
		const workRequests = fake.requests.filter(
			(r) => r.url.endsWith('/v1/chat/completions') || r.url.endsWith('/v1/embeddings'),
		);
		expect(workRequests).toHaveLength(0);
	});

	it('a throwing transport probe resolves typed-unavailable and never rejects', async () => {
		const adapter = new OpenAiAdapter({
			transport: async () => {
				throw new Error('connection refused');
			},
			endpoint: OA_ENDPOINT,
			model: 'test-model',
		});
		const caps = await adapter.capabilities();
		expect(caps.embed).toBe(false);
		expect(caps.chat).toBe(false);
		expect(caps.reason).toContain('unavailable');
	});

	it('sends Authorization only from the injected keychain dep', async () => {
		const fake = routedOpenAiFake();
		const adapter = makeOpenAiAdapter(fake, {
			apiKeySecretId: 'ai-provider-key',
			getApiKey: async () => 'secret-from-keychain',
		});
		await adapter.chat({ prompt: 'x' });
		const authed = fake.requests.find((r) => r.url.includes('/v1/chat/completions'));
		expect(authed?.headers?.['Authorization']).toBe('Bearer secret-from-keychain');
	});

	it('maps non-2xx and malformed bodies to typed errs without key material', async () => {
		const fake = new FakeTransport();
		fake.route('/v1/models', { data: [{ id: 'test-model' }] });
		fake.route('/v1/chat/completions', { error: 'boom' }, 503);
		const adapter = makeOpenAiAdapter(fake, {
			apiKeySecretId: 'ai-provider-key',
			getApiKey: async () => 'secret-from-keychain',
		});
		const httpResult = await adapter.chat({ prompt: 'x' });
		expect(httpResult.ok).toBe(false);
		if (!httpResult.ok) {
			expect(httpResult.error.kind).toBe('http');
			expect(JSON.stringify(httpResult.error)).not.toContain('secret-from-keychain');
		}

		const fake2 = new FakeTransport();
		fake2.route('/v1/models', { data: [{ id: 'test-model' }] });
		fake2.route('/v1/chat/completions', { bogus: true });
		fake2.route('/v1/embeddings', { data: [{ embedding: [1], index: 0 }] });
		const adapter2 = makeOpenAiAdapter(fake2);
		const malformedChat = await adapter2.chat({ prompt: 'x' });
		expect(malformedChat.ok).toBe(false);
		if (!malformedChat.ok) expect(malformedChat.error.kind).toBe('malformed');
		// One vector for two texts: count mismatch is malformed, never padded.
		const malformedEmbed = await adapter2.embed(['a', 'b']);
		expect(malformedEmbed.ok).toBe(false);
		if (!malformedEmbed.ok) expect(malformedEmbed.error.kind).toBe('malformed');
	});

	it('decide abstains with ok(null) without any transport call', async () => {
		const fake = routedOpenAiFake();
		const adapter = makeOpenAiAdapter(fake);
		const result = await adapter.decide({ state: 's', questions: {} });
		expect(result).toEqual({ ok: true, value: null });
		expect(fake.requests).toHaveLength(0);
	});
});

describe('providerFactory single-family selection', () => {
	const route = { endpoint: OA_ENDPOINT, model: 'test-model', secretId: '' };

	it('builds the OpenAI-compatible adapter for openai, Ollama for ollama, disabled otherwise', () => {
		const fake = routedOpenAiFake();
		const getApiKey = async (): Promise<string | null> => null;
		expect(buildFamilyPort('openai', route, fake.transport, getApiKey)).toBeInstanceOf(OpenAiAdapter);
		expect(buildFamilyPort('ollama', route, fake.transport, getApiKey)).toBeInstanceOf(OllamaAdapter);
		expect(buildFamilyPort('ollama', route, fake.transport, getApiKey)).not.toBeInstanceOf(OpenAiAdapter);
		expect(buildFamilyPort('disabled', route, fake.transport, getApiKey)).toBeInstanceOf(DisabledAiPort);
		expect(buildFamilyPort('unknown-family', route, fake.transport, getApiKey)).toBeInstanceOf(
			DisabledAiPort,
		);
	});

	it('a failing OpenAI probe never constructs or queries the Ollama adapter', async () => {
		const ollamaEmbed = vi.spyOn(OllamaAdapter.prototype, 'embed');
		const ollamaChat = vi.spyOn(OllamaAdapter.prototype, 'chat');
		try {
			const fake = new FakeTransport();
			fake.route('/v1/models', { error: 'boom' }, 500);
			const port = buildFamilyPort('openai', route, fake.transport, async () => null);
			expect(port).toBeInstanceOf(OpenAiAdapter);
			const caps = await port.capabilities();
			expect(caps.chat).toBe(false);
			const embed = await port.embed(['hello']);
			const chat = await port.chat({ prompt: 'x' });
			expect(embed.ok).toBe(false);
			expect(chat.ok).toBe(false);
			expect(ollamaEmbed).toHaveBeenCalledTimes(0);
			expect(ollamaChat).toHaveBeenCalledTimes(0);
			expect(fake.requests.every((r) => r.url.includes('/v1/models'))).toBe(true);
			expect(fake.requests.some((r) => r.url.includes('/api/'))).toBe(false);
		} finally {
			ollamaEmbed.mockRestore();
			ollamaChat.mockRestore();
		}
	});

	it('builds a distinct secondary port in the primary family, null when a secondary leaf is empty', () => {
		const fake = routedOpenAiFake();
		const getApiKey = async (): Promise<string | null> => null;
		const primary = buildFamilyPort('openai', route, fake.transport, getApiKey);
		const secondary = buildSecondaryPort(
			'openai',
			{ endpoint: 'http://other.test:1234', model: 'other-model', secretId: '' },
			fake.transport,
			getApiKey,
		);
		expect(secondary).toBeInstanceOf(OpenAiAdapter);
		expect(secondary).not.toBe(primary);
		expect(
			buildSecondaryPort(
				'openai',
				{ endpoint: '', model: 'other-model', secretId: '' },
				fake.transport,
				getApiKey,
			),
		).toBeNull();
		expect(
			buildSecondaryPort(
				'openai',
				{ endpoint: 'http://other.test:1234', model: '', secretId: '' },
				fake.transport,
				getApiKey,
			),
		).toBeNull();
	});

	it('main tribunal composition builds the OpenAI family for the stored openai provider', () => {
		const fake = routedOpenAiFake();
		const { primary, secondary } = buildTribunalPorts(
			{
				provider: 'openai',
				endpoint: OA_ENDPOINT,
				model: 'test-model',
				apiKeySecretId: '',
				secondaryEndpoint: 'http://other.test:1234',
				secondaryModel: 'other-model',
				secondaryApiKeySecretId: '',
				primaryTimeoutMs: 10000,
				secondaryTimeoutMs: 20000,
				strictOutputFilterEnabled: true,
			},
			fake.transport,
			async () => null,
		);
		expect(primary).toBeInstanceOf(OpenAiAdapter);
		expect(secondary).toBeInstanceOf(OpenAiAdapter);
		expect(secondary).not.toBe(primary);
	});

	it('times out a hung probe leg instead of wedging capabilities forever', async () => {
		vi.useFakeTimers();
		try {
			const baseline = vi.getTimerCount();
			const fake = new FakeTransport();
			fake.deferRoute('/api/tags');
			const adapter = makeAdapter(fake, { probeTimeoutMs: 3000 });
			const promise = adapter.capabilities();
			let settled = false;
			void promise.then(() => {
				settled = true;
			});
			await vi.advanceTimersByTimeAsync(2999);
			expect(settled).toBe(false);
			await vi.advanceTimersByTimeAsync(1);
			const caps = await promise;
			expect(settled).toBe(true);
			expect(caps.embed).toBe(false);
			expect(caps.chat).toBe(false);
			expect(vi.getTimerCount()).toBe(baseline);
		} finally {
			vi.useRealTimers();
		}
	});

	it('reuses the primary key for the secondary route only when its own reference is empty', async () => {
		const fake = new FakeTransport();
		fake.route('primary.test/api/tags', { models: [{ name: 'test-model' }] });
		fake.route('secondary.test/api/tags', { models: [{ name: 'other-model' }] });
		const getApiKey = async (id: string): Promise<string | null> =>
			id === 'primary-key' ? 'primary-secret' : id === 'secondary-key' ? 'secondary-secret' : null;
		const base = {
			enabled: true,
			provider: 'ollama',
			endpoint: 'http://primary.test',
			model: 'test-model',
			apiKeySecretId: 'primary-key',
			secondaryEndpoint: 'http://secondary.test',
			secondaryModel: 'other-model',
			primaryTimeoutMs: 10000,
			secondaryTimeoutMs: 20000,
			strictOutputFilterEnabled: true,
		};
		const reused = buildTribunalPorts(
			{ ...base, secondaryApiKeySecretId: '' },
			fake.transport,
			getApiKey,
		);
		if (reused.secondary === null) throw new Error('expected a secondary port');
		await reused.secondary.capabilities();
		const secondaryProbe = fake.requests.find((r) => r.url.startsWith('http://secondary.test'));
		expect(secondaryProbe?.headers?.['Authorization']).toBe('Bearer primary-secret');
		// Nothing was sent to the primary endpoint by the secondary probe.
		expect(fake.requests.some((r) => r.url.startsWith('http://primary.test'))).toBe(false);

		const explicit = buildTribunalPorts(
			{ ...base, secondaryApiKeySecretId: 'secondary-key' },
			fake.transport,
			getApiKey,
		);
		if (explicit.secondary === null) throw new Error('expected a secondary port');
		await explicit.secondary.capabilities();
		const explicitProbes = fake.requests.filter((r) => r.url.startsWith('http://secondary.test'));
		expect(explicitProbes[explicitProbes.length - 1]?.headers?.['Authorization']).toBe(
			'Bearer secondary-secret',
		);
	});

	it('re-probes after a transient probe failure and recovers without reconstruction', async () => {
		let down = true;
		const transport = async (req: { url: string }) => {
			if (req.url.includes('/api/tags')) {
				return down
					? { status: 500, json: {} }
					: { status: 200, json: { models: [{ name: 'test-model' }] } };
			}
			throw new Error(`unexpected url ${req.url}`);
		};
		const adapter = new OllamaAdapter({ transport, endpoint: ENDPOINT, model: 'test-model' });
		const first = await adapter.capabilities();
		expect(first.embed).toBe(false);
		down = false;
		const second = await adapter.capabilities();
		expect(second.embed).toBe(true);
		expect(second.chat).toBe(true);
	});

	it('reports a typed model-not-found when the probe list lacks the configured model', async () => {
		const fake = routedFake();
		const adapter = makeAdapter(fake, { model: 'typo-model' });
		const caps = await adapter.capabilities();
		expect(caps.embed).toBe(false);
		expect(caps.chat).toBe(false);
		expect(caps.reason).toContain('model not found');
		const embedded = await adapter.embed(['note']);
		expect(embedded.ok).toBe(false);
		if (!embedded.ok) expect(embedded.error).toMatchObject({ kind: 'unavailable' });
		expect(fake.requests.some((r) => r.url.includes('/api/embed'))).toBe(false);
	});

	it('builds only disabled ports when AI is switched off, with zero transport requests', async () => {
		const fake = routedFake();
		const settings = {
			enabled: false,
			provider: 'ollama',
			endpoint: ENDPOINT,
			model: 'test-model',
			apiKeySecretId: '',
			secondaryEndpoint: ENDPOINT,
			secondaryModel: 'other-model',
			secondaryApiKeySecretId: '',
			primaryTimeoutMs: 10000,
			secondaryTimeoutMs: 20000,
			strictOutputFilterEnabled: true,
		};
		const { primary, secondary } = buildTribunalPorts(settings, fake.transport, async () => null);
		expect(primary).toBeInstanceOf(DisabledAiPort);
		expect(secondary).toBeNull();
		const embedPort = buildEmbedPort(
			{ enabled: false, embeddingRoute: 'in-plugin-cdn', inPluginEmbeddingsEnabled: true, inPluginEmbeddingsPath: '', inPluginModelId: '' },
			primary,
		);
		expect(embedPort).toBeInstanceOf(DisabledAiPort);
		await primary.capabilities();
		await primary.embed(['note']);
		await primary.chat({ prompt: 'x' });
		expect(fake.requests).toHaveLength(0);
	});
});

describe('DisabledAiPort', () => {
	it('abstains from System-1 decisions with ok(null), never a transport call', async () => {
		const port = new DisabledAiPort();
		const decision = await port.decide({ state: 'idle', questions: {} });
		expect(decision).toEqual({ ok: true, value: null });
		expect(port.modelId).toBe('');
	});
});
