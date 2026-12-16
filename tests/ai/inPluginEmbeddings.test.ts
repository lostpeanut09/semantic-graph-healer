import { describe, expect, it, vi } from 'vitest';
import {
	IN_PLUGIN_CDN_SHA256,
	IN_PLUGIN_CDN_SPECIFIER,
	InPluginEmbeddingsAdapter,
	assertCdnBytesVerified,
	verifySha256Hex,
	type InPluginEmbeddingsDeps,
} from '../../src/ai/inPluginEmbeddings';
import { DisabledAiPort } from '../../src/ai/port';
import { buildEmbedPort } from '../../src/ai/providerFactory';

/**
 * In-plugin embeddings seam: external load only, off by default. The loader
 * is an injected spy — no real module is ever imported in tests, and the
 * disabled route must attempt zero imports across capabilities and embed.
 */

const USER_PATH = 'C:\\models\\transformers';
const PINNED = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2/dist/transformers.web.js';

interface MockLoader {
	loader: (specifier: string) => Promise<unknown>;
	calls: string[];
	pipelineArgs: unknown[][];
}

function mockLoader(
	vectors: Record<string, number[]> = { a: [1, 0], b: [0, 1] },
): MockLoader {
	const calls: string[] = [];
	const pipelineArgs: unknown[][] = [];
	const loader = vi.fn(async (specifier: string): Promise<unknown> => {
		calls.push(specifier);
		return {
			pipeline: async (...args: unknown[]) => {
				pipelineArgs.push(args);
				return async (text: string) => ({ data: vectors[text] ?? [0.5, -0.5] });
			},
		};
	});
	return { loader, calls, pipelineArgs };
}

function makeAdapter(
	mock: MockLoader,
	overrides: Partial<InPluginEmbeddingsDeps> = {},
): InPluginEmbeddingsAdapter {
	return new InPluginEmbeddingsAdapter({
		enabled: true,
		route: 'in-plugin-path',
		path: USER_PATH,
		modelId: 'Xenova/all-MiniLM-L6-v2',
		loader: mock.loader,
		...overrides,
	});
}

describe('InPluginEmbeddingsAdapter disabled route', () => {
	it('toggle off: capabilities embed false and the loader records zero calls', async () => {
		const mock = mockLoader();
		const adapter = makeAdapter(mock, { enabled: false });
		const caps = await adapter.capabilities();
		expect(caps.embed).toBe(false);
		expect(caps.chat).toBe(false);
		expect(caps.decide).toBe(false);
		const embed = await adapter.embed(['a']);
		expect(embed.ok).toBe(false);
		if (!embed.ok) expect(embed.error.kind).toBe('unavailable');
		expect(mock.calls).toHaveLength(0);
	});

	it('cdn route with toggle off attempts nothing', async () => {
		const mock = mockLoader();
		const adapter = makeAdapter(mock, { enabled: false, route: 'in-plugin-cdn', path: '' });
		const caps = await adapter.capabilities();
		expect(caps.embed).toBe(false);
		const embed = await adapter.embed(['a']);
		expect(embed.ok).toBe(false);
		expect(mock.calls).toHaveLength(0);
	});

	it('path route with toggle on but no path configured loads nothing', async () => {
		const mock = mockLoader();
		const adapter = makeAdapter(mock, { path: '' });
		const embed = await adapter.embed(['a']);
		expect(embed.ok).toBe(false);
		if (!embed.ok) expect(embed.error.kind).toBe('unavailable');
		expect(mock.calls).toHaveLength(0);
	});
});

describe('InPluginEmbeddingsAdapter user-path route', () => {
	it('first embed loads the user-folder specifier exactly once; later embeds reuse it', async () => {
		const mock = mockLoader();
		const adapter = makeAdapter(mock);

		// Capabilities alone must not load anything.
		const caps = await adapter.capabilities();
		expect(caps.embed).toBe(true);
		expect(caps.chat).toBe(false);
		expect(caps.decide).toBe(false);
		expect(caps.models).toEqual(['Xenova/all-MiniLM-L6-v2']);
		expect(mock.calls).toHaveLength(0);

		const first = await adapter.embed(['a', 'b']);
		expect(first.ok).toBe(true);
		if (!first.ok) throw new Error('expected embed to succeed');
		expect(Array.from(first.value[0] ?? [])).toEqual([1, 0]);
		expect(Array.from(first.value[1] ?? [])).toEqual([0, 1]);
		expect(mock.calls).toEqual([`${USER_PATH}/transformers.js`]);

		const second = await adapter.embed(['b']);
		expect(second.ok).toBe(true);
		expect(mock.calls).toHaveLength(1);

		// Pipeline created once, for feature extraction with the q8 preference.
		expect(mock.pipelineArgs).toHaveLength(1);
		const [task, model, options] = mock.pipelineArgs[0] ?? [];
		expect(task).toBe('feature-extraction');
		expect(model).toBe('Xenova/all-MiniLM-L6-v2');
		expect(options).toMatchObject({ dtype: 'q8' });
	});

	it('chat returns typed unavailable and decide returns ok(null), neither loading', async () => {
		const mock = mockLoader();
		const adapter = makeAdapter(mock);
		const chat = await adapter.chat({ prompt: 'x' });
		expect(chat.ok).toBe(false);
		if (!chat.ok) expect(chat.error.kind).toBe('unavailable');
		const decide = await adapter.decide({ state: 's', questions: {} });
		expect(decide).toEqual({ ok: true, value: null });
		expect(mock.calls).toHaveLength(0);
	});
});

describe('InPluginEmbeddingsAdapter cdn route', () => {
	it('invokes the loader with the pinned jsDelivr specifier constant', async () => {
		expect(IN_PLUGIN_CDN_SPECIFIER).toBe(PINNED);
		const mock = mockLoader();
		const adapter = makeAdapter(mock, { route: 'in-plugin-cdn', path: '' });
		const result = await adapter.embed(['a']);
		expect(result.ok).toBe(true);
		expect(mock.calls).toEqual([PINNED]);
	});
});

describe('InPluginEmbeddingsAdapter failure degradation', () => {
	it('loader rejection yields typed unavailable once — no retry across repeated embeds', async () => {
		const loader = vi.fn(async (): Promise<unknown> => {
			throw new Error('module not found');
		});
		const adapter = new InPluginEmbeddingsAdapter({
			enabled: true,
			route: 'in-plugin-path',
			path: USER_PATH,
			modelId: 'Xenova/all-MiniLM-L6-v2',
			loader,
		});
		const first = await adapter.embed(['a']);
		const second = await adapter.embed(['a']);
		expect(first.ok).toBe(false);
		expect(second.ok).toBe(false);
		if (!first.ok) expect(first.error.kind).toBe('unavailable');
		expect(loader).toHaveBeenCalledTimes(1);
		const caps = await adapter.capabilities();
		expect(caps.embed).toBe(false);
		expect(loader).toHaveBeenCalledTimes(1);
	});

	it('a loaded module without a pipeline function yields typed unavailable, loader called once', async () => {
		const loader = vi.fn(async (): Promise<unknown> => ({ notPipeline: true }));
		const adapter = new InPluginEmbeddingsAdapter({
			enabled: true,
			route: 'in-plugin-cdn',
			path: '',
			modelId: 'Xenova/all-MiniLM-L6-v2',
			loader,
		});
		const first = await adapter.embed(['a']);
		const second = await adapter.embed(['a']);
		expect(first.ok).toBe(false);
		expect(second.ok).toBe(false);
		if (!first.ok) expect(first.error.kind).toBe('unavailable');
		expect(loader).toHaveBeenCalledTimes(1);
	});

	it('wrong-shaped vectors yield a typed malformed err and the loader stays at one call', async () => {
		const loader = vi.fn(async (): Promise<unknown> => ({
			pipeline: async () => async () => ({ data: ['not-a-number'] }),
		}));
		const adapter = new InPluginEmbeddingsAdapter({
			enabled: true,
			route: 'in-plugin-path',
			path: USER_PATH,
			modelId: 'Xenova/all-MiniLM-L6-v2',
			loader,
		});
		const first = await adapter.embed(['a']);
		const second = await adapter.embed(['a']);
		expect(first.ok).toBe(false);
		expect(second.ok).toBe(false);
		if (!first.ok) expect(first.error.kind).toBe('malformed');
		expect(loader).toHaveBeenCalledTimes(1);
	});
});

describe('InPluginEmbeddingsAdapter hung loader (embed budget)', () => {
	it('times out when the module loader never resolves', async () => {
		vi.useFakeTimers();
		try {
			const baseline = vi.getTimerCount();
			const loader = vi.fn(() => new Promise<unknown>(() => undefined));
			const adapter = new InPluginEmbeddingsAdapter({
				enabled: true,
				route: 'in-plugin-path',
				path: USER_PATH,
				modelId: 'Xenova/all-MiniLM-L6-v2',
				loader,
				timeoutMs: 3000,
			});
			const promise = adapter.embed(['a']);
			let settled = false;
			void promise.then(() => {
				settled = true;
			});
			await vi.advanceTimersByTimeAsync(2999);
			expect(settled).toBe(false);
			await vi.advanceTimersByTimeAsync(1);
			const result = await promise;
			expect(settled).toBe(true);
			expect(result.ok).toBe(false);
			if (!result.ok) expect(result.error.kind).toBe('timeout');
			expect(vi.getTimerCount()).toBe(baseline);
		} finally {
			vi.useRealTimers();
		}
	});
});

describe('CDN integrity (production loader)', () => {
	it('verifies SHA-256 hex against the pinned digest', async () => {
		const bytes = new TextEncoder().encode('abc').buffer;
		await expect(
			verifySha256Hex(bytes, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'),
		).resolves.toBe(true);
		await expect(verifySha256Hex(bytes, IN_PLUGIN_CDN_SHA256)).resolves.toBe(false);
		expect(IN_PLUGIN_CDN_SHA256).toMatch(/^[0-9a-f]{64}$/);
	});

	it('rejects CDN bytes whose digest does not match the pin, before any import', async () => {
		// The gate productionLoader runs on fetched CDN bytes before import:
		// substituted bytes never reach the dynamic import.
		const substituted = new TextEncoder().encode('substituted module').buffer;
		await expect(assertCdnBytesVerified(substituted)).rejects.toThrow(/integrity/);
	});
});

describe('providerFactory.buildEmbedPort', () => {
	const familyPort = new DisabledAiPort();

	it('in-plugin-path with toggle on returns the in-plugin adapter driving the mock loader', async () => {
		const mock = mockLoader();
		const port = buildEmbedPort(
			{
				embeddingRoute: 'in-plugin-path',
				inPluginEmbeddingsEnabled: true,
				inPluginEmbeddingsPath: USER_PATH,
				inPluginModelId: 'Xenova/all-MiniLM-L6-v2',
			},
			familyPort,
			mock.loader,
		);
		expect(port).toBeInstanceOf(InPluginEmbeddingsAdapter);
		expect(port).not.toBe(familyPort);
		const result = await port.embed(['a']);
		expect(result.ok).toBe(true);
		expect(mock.calls).toEqual([`${USER_PATH}/transformers.js`]);
	});

	it('toggle off or provider route returns the family port unchanged with zero loader calls', async () => {
		const mock = mockLoader();
		const off = buildEmbedPort(
			{
				embeddingRoute: 'in-plugin-path',
				inPluginEmbeddingsEnabled: false,
				inPluginEmbeddingsPath: USER_PATH,
				inPluginModelId: 'Xenova/all-MiniLM-L6-v2',
			},
			familyPort,
			mock.loader,
		);
		expect(off).toBe(familyPort);
		const providerRoute = buildEmbedPort(
			{
				embeddingRoute: 'provider',
				inPluginEmbeddingsEnabled: true,
				inPluginEmbeddingsPath: USER_PATH,
				inPluginModelId: 'Xenova/all-MiniLM-L6-v2',
			},
			familyPort,
			mock.loader,
		);
		expect(providerRoute).toBe(familyPort);
		const caps = await off.capabilities();
		expect(caps.embed).toBe(false);
		expect(mock.calls).toHaveLength(0);
	});

	it('in-plugin-cdn with toggle on drives the pinned specifier through the factory', async () => {
		const mock = mockLoader();
		const port = buildEmbedPort(
			{
				embeddingRoute: 'in-plugin-cdn',
				inPluginEmbeddingsEnabled: true,
				inPluginEmbeddingsPath: '',
				inPluginModelId: 'Xenova/all-MiniLM-L6-v2',
			},
			familyPort,
			mock.loader,
		);
		expect(port).toBeInstanceOf(InPluginEmbeddingsAdapter);
		const result = await port.embed(['a']);
		expect(result.ok).toBe(true);
		expect(mock.calls).toEqual([PINNED]);
	});
});
