import { describe, expect, it } from 'vitest';
import { SerialQueue } from '../../src/infra/serialQueue';

const delay = (ms: number) => new Promise<void>((resolve) => window.setTimeout(resolve, ms));

describe('SerialQueue', () => {
	it('runs tasks one at a time in FIFO order', async () => {
		const queue = new SerialQueue();
		const order: string[] = [];
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});

		const first = queue.run(async () => {
			order.push('a:start');
			await gate;
			order.push('a:end');
		});
		const second = queue.run(async () => {
			order.push('b:start');
			order.push('b:end');
		});

		// While the first task is pending, the second task's body must not have run.
		await Promise.resolve();
		expect(order.join(',')).toBe('a:start');

		release();
		await Promise.all([first, second]);
		expect(order).toEqual(['a:start', 'a:end', 'b:start', 'b:end']);
	});

	it('never overlaps two tasks', async () => {
		const queue = new SerialQueue();
		let running = 0;
		const task = async () => {
			running += 1;
			// Fails the moment two tasks are in flight together.
			expect(running).toBe(1);
			await delay(1);
			running -= 1;
		};

		await Promise.all([queue.run(task), queue.run(task)]);
		expect(running).toBe(0);
	});

	it('keeps running after a rejected task', async () => {
		const queue = new SerialQueue();

		await expect(queue.run(() => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
		await expect(queue.run(() => Promise.resolve(42))).resolves.toBe(42);
	});

	it('returns the task result', async () => {
		const queue = new SerialQueue();

		await expect(queue.run(() => Promise.resolve('value'))).resolves.toBe('value');
	});

	it('idle() settles only after the tail task settles', async () => {
		const queue = new SerialQueue();
		const completed: string[] = [];

		const first = queue.run(async () => {
			await delay(5);
			completed.push('first');
		});
		const second = queue.run(async () => {
			await delay(1);
			completed.push('second');
		});

		await queue.idle();
		expect(completed).toEqual(['first', 'second']);
		await Promise.all([first, second]);

		// A rejection settles idle() too instead of leaving it pending forever.
		const rejected = queue.run(() => Promise.reject(new Error('boom')));
		const idleAfterRejection = queue.idle();
		await expect(rejected).rejects.toThrow('boom');
		await expect(idleAfterRejection).resolves.toBeUndefined();
	});
});
