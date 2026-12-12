import { afterEach, describe, expect, it, vi } from 'vitest';
import { runChunked, TIME_BUDGET_MS, yieldToMain } from '../../../src/core/index/yieldToMain';

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

describe('runChunked', () => {
	it('yields exactly when the 8 ms budget is exhausted, never before', async () => {
		// Each item costs 3 ms on the injected clock: 3 items fit in the 8 ms
		// budget, the third item's completion (9 ms) crosses it.
		let clock = 0;
		const events: string[] = [];
		const items = Array.from({ length: 10 }, (_, index) => index);

		await runChunked(
			items,
			(item) => {
				clock += 3;
				events.push(`run:${item}`);
			},
			{
				budgetMs: 8,
				now: () => clock,
				yield: () => {
					events.push('yield');
					return Promise.resolve();
				},
			},
		);

		expect(events).toEqual([
			'run:0',
			'run:1',
			'run:2',
			'yield',
			'run:3',
			'run:4',
			'run:5',
			'yield',
			'run:6',
			'run:7',
			'run:8',
			'yield',
			'run:9',
		]);
	});

	it('never yields when the whole list fits in one budget', async () => {
		let clock = 0;
		const yieldSpy = vi.fn(() => Promise.resolve());

		await runChunked([1, 2], () => {
			clock += 3;
		}, { budgetMs: 8, now: () => clock, yield: yieldSpy });

		expect(yieldSpy).not.toHaveBeenCalled();
	});

	it('uses the default 8 ms budget', () => {
		expect(TIME_BUDGET_MS).toBe(8);
	});
});

describe('yieldToMain', () => {
	it('uses scheduler.yield when the platform provides it', async () => {
		const yieldSpy = vi.fn(() => Promise.resolve());
		vi.stubGlobal('scheduler', { yield: yieldSpy });

		await yieldToMain();

		expect(yieldSpy).toHaveBeenCalledTimes(1);
	});

	it('falls back to a timer when scheduler.yield is absent', async () => {
		vi.useFakeTimers();
		vi.stubGlobal('scheduler', undefined);

		const pending = yieldToMain();
		expect(vi.getTimerCount()).toBe(1);
		await vi.advanceTimersByTimeAsync(0);

		await expect(pending).resolves.toBeUndefined();
	});

	it('prefers setImmediate over the clamped timer when the loop provides it', async () => {
		vi.useFakeTimers();
		vi.stubGlobal('scheduler', undefined);
		const immediate = vi.fn((callback: () => void) => callback());
		vi.stubGlobal('setImmediate', immediate);

		await yieldToMain();

		expect(immediate).toHaveBeenCalledTimes(1);
	});

	it('falls back to setTimeout when neither scheduler nor setImmediate exist', async () => {
		vi.useFakeTimers();
		vi.stubGlobal('scheduler', undefined);
		vi.stubGlobal('setImmediate', undefined);

		const pending = yieldToMain();
		expect(vi.getTimerCount()).toBe(1);
		await vi.advanceTimersByTimeAsync(0);

		await expect(pending).resolves.toBeUndefined();
	});
});
