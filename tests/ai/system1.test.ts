import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	buildSystem1Port,
	decideAdvisory,
	System1Adapter,
} from '../../src/ai/system1Adapter';
import type { System1Request } from '../../src/ai/port';
import { FakeTransport, loadAiFixture } from './fakeTransport';

/**
 * System-1 (Jev-compatible) adapter over recorded fixtures only: abstention
 * and every failure read as `null` through the advisory wrapper — never a
 * coerced 0.5 — and probabilities stay advisory (no gate is wired here).
 */

const ENDPOINT = 'http://127.0.0.1:8017';

const REQ: System1Request = {
	state: 'alpha links two communities',
	questions: {
		is_bridge: { type: 'noul', instructions: 'Is alpha a bridge note?' },
		triage: { type: 'choice', instructions: 'Pick a triage lane' },
		urgency: { type: 'score', instructions: 'Rate the urgency' },
	},
};

function settingsLike(overrides: Record<string, unknown> = {}): Parameters<typeof buildSystem1Port>[0] {
	return {
		system1Enabled: true,
		system1Endpoint: ENDPOINT,
		system1Model: 'rizzo-latest',
		system1TimeoutMs: 10000,
		...overrides,
	};
}

/** Factory-built port (never a hand-built adapter): the legs below run against it. */
function makePort(fake: FakeTransport, overrides: Record<string, unknown> = {}): System1Adapter {
	const port = buildSystem1Port(settingsLike(overrides), fake.transport, async () => null);
	if (port === null) throw new Error('expected an enabled System-1 port');
	return port;
}

function routedFake(): FakeTransport {
	const fake = new FakeTransport();
	fake.route('/v1/models', { data: [{ id: 'rizzo-latest' }] });
	fake.routeFixture('/v1/systemone', 'rizzoSystemone.json');
	return fake;
}

interface FixtureShape {
	model: string;
	status: string;
	answers: Record<string, Record<string, unknown>>;
}

function cloneFixture(name: string): FixtureShape {
	return structuredClone(loadAiFixture(name)) as FixtureShape;
}

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe('System1Adapter decide', () => {
	it('posts {state, model, questions} to /v1/systemone and normalizes the noul answer', async () => {
		const fake = routedFake();
		const port = makePort(fake);

		const result = await port.decide(REQ);

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value).not.toBeNull();
		const bridge = result.value?.answers['is_bridge'];
		expect(bridge).toEqual({ type: 'noul', noul: 0.82 });
		const noul = (bridge as { noul: number }).noul;
		expect(noul).toBeGreaterThanOrEqual(0);
		expect(noul).toBeLessThanOrEqual(1);

		const post = fake.requests.find((r) => r.method === 'POST');
		expect(post?.url).toBe(`${ENDPOINT}/v1/systemone`);
		expect(post?.parsedBody).toEqual({
			state: REQ.state,
			model: 'rizzo-latest',
			questions: REQ.questions,
		});
	});

	it('normalizes choice and score answers with their probability maps', async () => {
		const fake = routedFake();
		const port = makePort(fake);

		const result = await port.decide(REQ);

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value?.answers['triage']).toEqual({
			type: 'choice',
			choice: 'review',
			probabilities: { review: 0.7, ignore: 0.2, defer: 0.1 },
			confidence: 0.7,
		});
		expect(result.value?.answers['urgency']).toEqual({
			type: 'score',
			score: 'high',
			legend: ['low', 'medium', 'high'],
			probabilities: { low: 0.1, medium: 0.2, high: 0.7 },
			confidence: 0.7,
		});
		expect(result.value?.status).toBe('ok');
	});

	it('strips unknown response fields at the boundary', async () => {
		const variant = cloneFixture('rizzoSystemone.json');
		variant.answers['is_bridge'] = { ...variant.answers['is_bridge'], junk: 123, extra: 'x' };
		const fake = new FakeTransport();
		fake.route('/v1/models', { data: [{ id: 'rizzo-latest' }] });
		fake.route('/v1/systemone', variant);
		const port = makePort(fake);

		const result = await port.decide(REQ);

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value?.answers['is_bridge']).toEqual({ type: 'noul', noul: 0.82 });
	});

	it('maps a probability map summing outside 1 ± 0.01 to a typed err and advisory null', async () => {
		const variant = cloneFixture('rizzoSystemone.json');
		variant.answers['triage'] = {
			type: 'choice',
			choice: 'review',
			probabilities: { review: 0.9, ignore: 0.9 },
			confidence: 0.9,
		};
		const fake = new FakeTransport();
		fake.route('/v1/models', { data: [{ id: 'rizzo-latest' }] });
		fake.route('/v1/systemone', variant);
		const port = makePort(fake);

		const result = await port.decide(REQ);

		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error.kind).toBe('malformed');
		expect(await decideAdvisory(port, REQ)).toBeNull();
	});

	it('maps an out-of-range noul probability to a typed err and advisory null', async () => {
		const variant = cloneFixture('rizzoSystemone.json');
		variant.answers['is_bridge'] = { type: 'noul', noul: 1.5 };
		const fake = new FakeTransport();
		fake.route('/v1/models', { data: [{ id: 'rizzo-latest' }] });
		fake.route('/v1/systemone', variant);
		const port = makePort(fake);

		const result = await port.decide(REQ);

		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error.kind).toBe('malformed');
		expect(await decideAdvisory(port, REQ)).toBeNull();
	});

	it('returns the typed decision through decideAdvisory on a good response', async () => {
		const fake = routedFake();
		const port = makePort(fake);

		const advisory = await decideAdvisory(port, REQ);

		expect(advisory).not.toBeNull();
		expect(advisory?.answers['is_bridge']).toEqual({ type: 'noul', noul: 0.82 });
	});
});

describe('System1Adapter abstention', () => {
	it('yields ok(null) from decide and strict null from decideAdvisory on the abstain fixture', async () => {
		const fake = new FakeTransport();
		fake.route('/v1/models', { data: [{ id: 'rizzo-latest' }] });
		fake.routeFixture('/v1/systemone', 'rizzoAbstain.json');
		const port = makePort(fake);

		const result = await port.decide(REQ);

		// Strict null — never a coerced 0.5-style probability.
		expect(result).toEqual({ ok: true, value: null });
		if (!result.ok) return;
		expect(result.value).toBeNull();
		expect(result.value).not.toBe(0.5);
		expect(await decideAdvisory(port, REQ)).toBeNull();
	});

	it('abstains when probability fields are missing', async () => {
		const variant = cloneFixture('rizzoSystemone.json');
		variant.answers['is_bridge'] = { type: 'noul' };
		const fake = new FakeTransport();
		fake.route('/v1/models', { data: [{ id: 'rizzo-latest' }] });
		fake.route('/v1/systemone', variant);
		const port = makePort(fake);

		const result = await port.decide(REQ);

		expect(result).toEqual({ ok: true, value: null });
		expect(await decideAdvisory(port, REQ)).toBeNull();
	});

	it('abstains on an uncertain top-level status', async () => {
		const variant = cloneFixture('rizzoSystemone.json');
		variant.status = 'uncertain';
		const fake = new FakeTransport();
		fake.route('/v1/models', { data: [{ id: 'rizzo-latest' }] });
		fake.route('/v1/systemone', variant);
		const port = makePort(fake);

		const result = await port.decide(REQ);

		expect(result).toEqual({ ok: true, value: null });
		expect(await decideAdvisory(port, REQ)).toBeNull();
	});
});

describe('System1Adapter probe and timeout', () => {
	it('reports decide false with a typed reason when the probe transport throws', async () => {
		const port = buildSystem1Port(
			settingsLike(),
			async () => {
				throw new Error('connection refused');
			},
			async () => null,
		);
		if (port === null) throw new Error('expected an enabled System-1 port');

		const caps = await port.capabilities();

		expect(caps.decide).toBe(false);
		expect(caps.embed).toBe(false);
		expect(caps.chat).toBe(false);
		expect(caps.models).toEqual([]);
		expect(caps.reason).toContain('unavailable');
		expect(await decideAdvisory(port, REQ)).toBeNull();
	});

	it('times out a hung decide at system1TimeoutMs under fake timers and the next call proceeds', async () => {
		vi.useFakeTimers();
		try {
			const fake = new FakeTransport();
			fake.route('/v1/models', { data: [{ id: 'rizzo-latest' }] });
			const hung = fake.deferRoute('/v1/systemone');
			const port = makePort(fake, { system1TimeoutMs: 5000 });
			const baseline = vi.getTimerCount();

			let settled = false;
			const pending = port.decide(REQ).then((result) => {
				settled = true;
				return result;
			});
			await vi.advanceTimersByTimeAsync(4999);
			expect(settled).toBe(false);
			await vi.advanceTimersByTimeAsync(1);
			const result = await pending;

			expect(result.ok).toBe(false);
			if (!result.ok) {
				expect(result.error.kind).toBe('timeout');
				if (result.error.kind === 'timeout') expect(result.error.timeoutMs).toBe(5000);
			}
			expect(vi.getTimerCount()).toBe(baseline);

			// The slot is free: releasing the deferred route lets the next call succeed.
			hung.release(loadAiFixture('rizzoSystemone.json'));
			const next = await port.decide(REQ);
			expect(next.ok).toBe(true);
			if (next.ok) expect(next.value?.answers['is_bridge']).toEqual({ type: 'noul', noul: 0.82 });
			expect(vi.getTimerCount()).toBe(baseline);
		} finally {
			vi.useRealTimers();
		}
	});
});

describe('buildSystem1Port construction', () => {
	it('returns a System1Adapter when system1Enabled is true', async () => {
		const fake = routedFake();
		const port = buildSystem1Port(settingsLike(), fake.transport, async () => null);

		expect(port).toBeInstanceOf(System1Adapter);
		if (port === null) return;
		const caps = await port.capabilities();
		expect(caps.decide).toBe(true);
		expect(caps.embed).toBe(false);
		expect(caps.chat).toBe(false);
		expect(caps.models).toEqual(['rizzo-latest']);
	});

	it('falls back to the default endpoint and model on minimal enabled settings', async () => {
		const fake = new FakeTransport();
		fake.route('/v1/models', { data: [{ id: 'rizzo-latest' }] });
		const port = buildSystem1Port({ system1Enabled: true }, fake.transport, async () => null);

		expect(port).toBeInstanceOf(System1Adapter);
		if (port === null) return;
		await port.capabilities();
		expect(fake.requests[0]?.url).toBe('http://127.0.0.1:8017/v1/models');
	});

	it('returns null with the default (disabled) setting and attempts no transport call', () => {
		const fake = new FakeTransport();
		const port = buildSystem1Port(
			settingsLike({ system1Enabled: false }),
			fake.transport,
			async () => null,
		);

		expect(port).toBeNull();
		expect(fake.requests).toHaveLength(0);
	});

	it('returns typed unavailable for embed/chat on this decide-only route', async () => {
		const fake = routedFake();
		const port = makePort(fake);

		const embed = await port.embed(['hello']);
		const chat = await port.chat({ prompt: 'x' });

		expect(embed.ok).toBe(false);
		if (!embed.ok) expect(embed.error.kind).toBe('unavailable');
		expect(chat.ok).toBe(false);
		if (!chat.ok) expect(chat.error.kind).toBe('unavailable');
		expect(fake.requests).toHaveLength(0);
	});

	it('times out when the models probe hangs, inside the decide budget', async () => {
		vi.useFakeTimers();
		try {
			const baseline = vi.getTimerCount();
			const fake = new FakeTransport();
			fake.deferRoute('/v1/models');
			fake.routeFixture('/v1/systemone', 'rizzoSystemone.json');
			const port = makePort(fake, { system1TimeoutMs: 3000 });
			const promise = port.decide(REQ);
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
			// Either the outer unit race or the inner probe race wins the tie;
			// both are typed failures that free the caller at the budget.
			if (!result.ok) expect(['timeout', 'unavailable']).toContain(result.error.kind);
			expect(vi.getTimerCount()).toBe(baseline);
		} finally {
			vi.useRealTimers();
		}
	});

	it('re-probes after a transient failure and reports a missing configured model typed', async () => {
		let down = true;
		const transport = async (req: { url: string }) => {
			if (req.url.includes('/v1/models')) {
				return down
					? { status: 503, json: {} }
					: { status: 200, json: { data: [{ id: 'rizzo-latest' }] } };
			}
			throw new Error(`unexpected url ${req.url}`);
		};
		const port = buildSystem1Port(settingsLike(), transport, async () => null);
		if (port === null) throw new Error('expected an enabled System-1 port');
		expect((await port.capabilities()).decide).toBe(false);
		down = false;
		expect((await port.capabilities()).decide).toBe(true);

		const missing = buildSystem1Port(
			settingsLike({ system1Model: 'nope-model' }),
			transport,
			async () => null,
		);
		if (missing === null) throw new Error('expected an enabled System-1 port');
		const caps = await missing.capabilities();
		expect(caps.decide).toBe(false);
		expect(caps.reason).toContain('model not found');
		const decided = await missing.decide(REQ);
		expect(decided.ok).toBe(false);
		if (!decided.ok) expect(decided.error).toMatchObject({ kind: 'unavailable' });
	});

	it('sends Authorization only from its own secret reference, never the primary provider key', async () => {
		const fake = routedFake();
		const port = buildSystem1Port(
			settingsLike({ system1ApiKeySecretId: 'system1-key' }),
			fake.transport,
			async (id) => {
				if (id === 'system1-key') return 'system1-secret';
				if (id === 'ai-provider-key') return 'primary-secret';
				return null;
			},
		);
		if (port === null) throw new Error('expected an enabled System-1 port');

		await port.decide(REQ);

		const post = fake.requests.find((r) => r.method === 'POST');
		expect(post?.headers?.['Authorization']).toBe('Bearer system1-secret');

		// The primary provider's reference alone must never authenticate
		// System-1 calls to a (possibly different) endpoint.
		const fake2 = routedFake();
		const leaked = buildSystem1Port(
			settingsLike({ apiKeySecretId: 'ai-provider-key' }),
			fake2.transport,
			async () => 'primary-secret',
		);
		if (leaked === null) throw new Error('expected an enabled System-1 port');
		await leaked.decide(REQ);
		const leakedPost = fake2.requests.find((r) => r.method === 'POST');
		expect(leakedPost?.headers?.['Authorization']).toBeUndefined();
	});
});
