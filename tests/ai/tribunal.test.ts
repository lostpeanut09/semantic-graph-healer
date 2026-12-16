import { describe, expect, it } from 'vitest';
import type { Finding } from '../../src/core/detection/types';
import { OllamaAdapter } from '../../src/ai/ollamaAdapter';
import { DisabledAiPort } from '../../src/ai/port';
import { TribunalService, consensusFor, runTribunal, type ModelAnswer } from '../../src/ai/tribunal';
import { buildTribunalPorts, buildTribunalService } from '../../src/ai/providerFactory';
import { FakeTransport } from './fakeTransport';

/**
 * Tribunal consensus (AIS-01/02/03/19): agree, conflict, single-answer and
 * no-answer rows over two fixture-backed Ollama models; per-model total
 * budgets; the secondary port is constructed from its own settings tuple and
 * never fabricated from the primary.
 */

function makeFinding(overrides: Partial<Finding> = {}): Finding {
	return {
		id: 'finding-1',
		kind: 'orphan',
		confidence: 0.9,
		notes: ['notes/A.md', 'notes/B.md'],
		explanation: 'Note A has no incoming links',
		suggestion: { kind: 'reconnect-orphan', payload: { note: 'notes/A.md' } },
		...overrides,
	};
}

function chatBody(model: string, content: string): unknown {
	return {
		model,
		message: { role: 'assistant', content },
		done: true,
		prompt_eval_count: 100,
		eval_count: 20,
	};
}

const STABLE_JSON = '{"verdict":"STABLE","confidence":0.9,"rationale":"Links look intact"}';
const CONFLICT_JSON = '{"verdict":"CONFLICT","confidence":0.6,"rationale":"Signals disagree"}';

interface PortRig {
	fake: FakeTransport;
	primary: OllamaAdapter;
	secondary: OllamaAdapter;
}

function twoPortRig(primaryContent: string, secondaryContent: string | null): PortRig {
	const fake = new FakeTransport();
	fake.route('primary.test/api/tags', { models: [{ name: 'model-primary' }] });
	fake.route('secondary.test/api/tags', { models: [{ name: 'model-secondary' }] });
	fake.route('primary.test/api/chat', chatBody('model-primary', primaryContent));
	if (secondaryContent !== null) {
		fake.route('secondary.test/api/chat', chatBody('model-secondary', secondaryContent));
	}
	const primary = new OllamaAdapter({ transport: fake.transport, endpoint: 'http://primary.test', model: 'model-primary' });
	const secondary = new OllamaAdapter({
		transport: fake.transport,
		endpoint: 'http://secondary.test',
		model: 'model-secondary',
	});
	return { fake, primary, secondary };
}

describe('consensusFor matrix', () => {
	const a: ModelAnswer = { model: 'm-a', verdict: 'STABLE', confidence: 0.9, rationale: 'ok' };
	const b: ModelAnswer = { model: 'm-b', verdict: 'STABLE', confidence: 0.8, rationale: 'fine' };
	const c: ModelAnswer = { model: 'm-c', verdict: 'CONFLICT', confidence: 0.7, rationale: 'bad' };

	it('agree -> model verdict with both entries', () => {
		const r = consensusFor(a, b);
		expect(r.verdict).toBe('STABLE');
		expect(r.consensus).toBe('agree');
		expect(r.models).toEqual([a, b]);
	});

	it('disagree -> CONFLICT/conflict with both rationales kept', () => {
		const r = consensusFor(a, c);
		expect(r.verdict).toBe('CONFLICT');
		expect(r.consensus).toBe('conflict');
		expect(r.models).toEqual([a, c]);
	});

	it('one answer -> SINGLE_VERIFIED, never a stamped STABLE', () => {
		expect(consensusFor(a, null)).toEqual({ verdict: 'STABLE', consensus: 'SINGLE_VERIFIED', models: [a] });
		expect(consensusFor(null, b)).toEqual({ verdict: 'STABLE', consensus: 'SINGLE_VERIFIED', models: [b] });
	});

	it('no answers -> UNCERTAIN/none with no model entries', () => {
		expect(consensusFor(null, null)).toEqual({ verdict: 'UNCERTAIN', consensus: 'none', models: [] });
	});
});

describe('runTribunal over fixture-backed ports', () => {
	it('two agreeing models produce an agree verdict with per-model entries and token sums', async () => {
		const { primary, secondary } = twoPortRig(STABLE_JSON, STABLE_JSON);
		const result = await runTribunal({ primary, secondary }, makeFinding());
		expect(result.rationale.verdict).toBe('STABLE');
		expect(result.rationale.consensus).toBe('agree');
		expect(result.rationale.models).toHaveLength(2);
		expect(result.rationale.models[0]).toMatchObject({ model: 'model-primary', verdict: 'STABLE', confidence: 0.9 });
		expect(result.rationale.models[1]).toMatchObject({ model: 'model-secondary', verdict: 'STABLE', confidence: 0.9 });
		expect(result.promptTokens).toBe(200);
		expect(result.completionTokens).toBe(40);
	});

	it('only the primary answering yields SINGLE_VERIFIED', async () => {
		const { primary, secondary } = twoPortRig(STABLE_JSON, null);
		const result = await runTribunal({ primary, secondary }, makeFinding());
		expect(result.rationale.verdict).toBe('STABLE');
		expect(result.rationale.consensus).toBe('SINGLE_VERIFIED');
		expect(result.rationale.models).toHaveLength(1);
	});

	it('a hung secondary times out independently and still yields SINGLE_VERIFIED', async () => {
		const rig = twoPortRig(STABLE_JSON, STABLE_JSON);
		// Replace the secondary chat route behaviour with a never-yet-resolving
		// one on a fresh rig: primary answers, secondary hangs past its budget.
		const fake = new FakeTransport();
		fake.route('primary.test/api/tags', { models: [{ name: 'model-primary' }] });
		fake.route('secondary.test/api/tags', { models: [{ name: 'model-secondary' }] });
		fake.route('primary.test/api/chat', chatBody('model-primary', STABLE_JSON));
		const deferred = fake.deferRoute('secondary.test/api/chat');
		const primary = new OllamaAdapter({ transport: fake.transport, endpoint: 'http://primary.test', model: 'model-primary' });
		const secondary = new OllamaAdapter({
			transport: fake.transport,
			endpoint: 'http://secondary.test',
			model: 'model-secondary',
		});
		expect(rig.primary).toBeInstanceOf(OllamaAdapter);
		const result = await runTribunal({ primary, secondary, secondaryTimeoutMs: 40 }, makeFinding());
		expect(result.rationale.consensus).toBe('SINGLE_VERIFIED');
		deferred.release(chatBody('model-secondary', STABLE_JSON));
	});

	it('both models failing yields UNCERTAIN/none and the service caches that verdict', async () => {
		const fake = new FakeTransport();
		fake.route('primary.test/api/tags', { models: [{ name: 'model-primary' }] });
		fake.route('secondary.test/api/tags', { models: [{ name: 'model-secondary' }] });
		const primary = new OllamaAdapter({ transport: fake.transport, endpoint: 'http://primary.test', model: 'model-primary' });
		const secondary = new OllamaAdapter({
			transport: fake.transport,
			endpoint: 'http://secondary.test',
			model: 'model-secondary',
		});
		const service = new TribunalService({ primary, secondary });
		const rationale = await service.reasonAbout(makeFinding());
		expect(rationale?.verdict).toBe('UNCERTAIN');
		expect(rationale?.consensus).toBe('none');
		expect(service.rationaleFor('finding-1')?.verdict).toBe('UNCERTAIN');
	});

	it('disagreeing models yield CONFLICT with both rationales', async () => {
		const { primary, secondary } = twoPortRig(STABLE_JSON, CONFLICT_JSON);
		const service = new TribunalService({ primary, secondary });
		const rationale = await service.reasonAbout(makeFinding());
		expect(rationale?.verdict).toBe('CONFLICT');
		expect(rationale?.consensus).toBe('conflict');
		expect(rationale?.models.map((m) => m.rationale)).toEqual(['Links look intact', 'Signals disagree']);
	});
});

describe('main.ts composition factory (secondary construction)', () => {
	const baseSettings = {
		provider: 'ollama',
		endpoint: 'http://primary.test',
		model: 'model-primary',
		apiKeySecretId: '',
		secondaryEndpoint: 'http://secondary.test',
		secondaryModel: 'model-secondary',
		secondaryApiKeySecretId: '',
		primaryTimeoutMs: 10_000,
		secondaryTimeoutMs: 20_000,
		strictOutputFilterEnabled: true,
	};

	it('builds distinct primary and secondary instances and calls both endpoint/model pairs', async () => {
		const fake = new FakeTransport();
		fake.route('primary.test/api/tags', { models: [{ name: 'model-primary' }] });
		fake.route('secondary.test/api/tags', { models: [{ name: 'model-secondary' }] });
		fake.route('primary.test/api/chat', chatBody('model-primary', STABLE_JSON));
		fake.route('secondary.test/api/chat', chatBody('model-secondary', STABLE_JSON));
		const { primary, secondary } = buildTribunalPorts(baseSettings, fake.transport, async () => null);
		expect(secondary).not.toBeNull();
		expect(primary).not.toBe(secondary);
		expect(primary).toBeInstanceOf(OllamaAdapter);
		expect(secondary).toBeInstanceOf(OllamaAdapter);

		const result = await runTribunal({ primary, secondary }, makeFinding());
		expect(result.rationale.consensus).toBe('agree');
		const chatBodies = fake.requests
			.filter((r) => r.url.includes('/api/chat'))
			.map((r) => (r.parsedBody as { model?: string }).model)
			.sort();
		expect(chatBodies).toEqual(['model-primary', 'model-secondary']);
		const hosts = new Set(fake.requests.map((r) => new URL(r.url).host));
		expect(hosts).toEqual(new Set(['primary.test', 'secondary.test']));
	});

	it('empty secondary leaves yield secondary=null and a single-endpoint SINGLE_VERIFIED vote', async () => {
		const fake = new FakeTransport();
		fake.route('primary.test/api/tags', { models: [{ name: 'model-primary' }] });
		fake.route('primary.test/api/chat', chatBody('model-primary', STABLE_JSON));
		const { primary, secondary } = buildTribunalPorts(
			{ ...baseSettings, secondaryEndpoint: '', secondaryModel: '' },
			fake.transport,
			async () => null,
		);
		expect(secondary).toBeNull();
		const service = new TribunalService({ primary, secondary });
		const rationale = await service.reasonAbout(makeFinding());
		expect(rationale?.consensus).toBe('SINGLE_VERIFIED');
		const hosts = new Set(fake.requests.map((r) => new URL(r.url).host));
		expect(hosts).toEqual(new Set(['primary.test']));
	});

	it('a disabled provider makes zero transport calls through the service and warming, rationale stays null', async () => {
		const fake = new FakeTransport();
		const service = buildTribunalService(
			{
				provider: 'disabled',
				endpoint: 'http://primary.test',
				model: 'model-primary',
				apiKeySecretId: '',
				secondaryEndpoint: 'http://secondary.test',
				secondaryModel: 'model-secondary',
				secondaryApiKeySecretId: '',
				primaryTimeoutMs: 10_000,
				secondaryTimeoutMs: 20_000,
				strictOutputFilterEnabled: true,
			},
			fake.transport,
			async () => null,
		);
		const finding = makeFinding();
		await expect(service.reasonAbout(finding)).resolves.toBeNull();
		expect(service.rationaleFor(finding.id)).toBeNull();
		await service.warmReport([finding]);
		expect(service.rationaleFor(finding.id)).toBeNull();
		expect(fake.requests).toHaveLength(0);
	});

	it('a malformed provider body yields UNCERTAIN from the tribunal with no exception escaping', async () => {
		const fake = new FakeTransport();
		fake.route('primary.test/api/tags', { models: [{ name: 'model-primary' }] });
		fake.route('primary.test/api/chat', { bogus: true });
		const primary = new OllamaAdapter({
			transport: fake.transport,
			endpoint: 'http://primary.test',
			model: 'model-primary',
		});
		const service = new TribunalService({ primary, secondary: null });
		const rationale = await service.reasonAbout(makeFinding());
		expect(rationale?.verdict).toBe('UNCERTAIN');
		expect(rationale?.consensus).toBe('none');
		expect(service.rationaleFor('finding-1')?.verdict).toBe('UNCERTAIN');
	});

	it('secondary null plus primary failure yields UNCERTAIN and touches only the primary endpoint', async () => {
		const fake = new FakeTransport();
		fake.route('primary.test/api/tags', { models: [{ name: 'model-primary' }] });
		// No chat route: the primary attempt fails at the transport.
		const primary = new OllamaAdapter({
			transport: fake.transport,
			endpoint: 'http://primary.test',
			model: 'model-primary',
		});
		const service = new TribunalService({ primary, secondary: null });
		const rationale = await service.reasonAbout(makeFinding());
		expect(rationale?.verdict).toBe('UNCERTAIN');
		expect(rationale?.consensus).toBe('none');
		const hosts = new Set(fake.requests.map((r) => new URL(r.url).host));
		expect(hosts).toEqual(new Set(['primary.test']));
	});

	it('a disabled provider yields a disabled primary port with no transport', async () => {
		const fake = new FakeTransport();
		const { primary, secondary } = buildTribunalPorts(
			{ ...baseSettings, provider: 'disabled' },
			fake.transport,
			async () => null,
		);
		expect(primary).toBeInstanceOf(DisabledAiPort);
		expect(secondary).toBeNull();
		const caps = await primary.capabilities();
		expect(caps.chat).toBe(false);
		expect(fake.requests).toHaveLength(0);
	});
});
