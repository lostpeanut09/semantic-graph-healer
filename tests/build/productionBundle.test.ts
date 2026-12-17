import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { buildLockPath, withBuildLock } from './productionBundle';

/**
 * The lock that serializes the two bundle suites' use of the shared main.js.
 * These tests exercise the primitive itself - never a real build.
 */

afterEach(() => {
	rmSync(buildLockPath, { force: true });
});

describe('withBuildLock', () => {
	it('serializes concurrent critical sections instead of interleaving them', async () => {
		const events: string[] = [];
		let active = 0;
		const section = (name: string, holdMs: number) => async () => {
			active += 1;
			expect(active, 'two critical sections held the lock at once').toBe(1);
			events.push(`${name}:start`);
			await new Promise((resolve) => window.setTimeout(resolve, holdMs));
			events.push(`${name}:end`);
			active -= 1;
		};

		await Promise.all([withBuildLock(section('a', 60)), withBuildLock(section('b', 10))]);

		expect(events).toEqual(['a:start', 'a:end', 'b:start', 'b:end']);
	});

	it('reclaims a stale lock instead of waiting forever', async () => {
		mkdirSync(dirname(buildLockPath), { recursive: true });
		writeFileSync(buildLockPath, '999999999\n');
		const old = new Date(Date.now() - 20 * 60_000);
		utimesSync(buildLockPath, old, old);

		await expect(withBuildLock(() => 'acquired')).resolves.toBe('acquired');
		expect(existsSync(buildLockPath)).toBe(false);
	});

	it('releases the lock even when the critical section throws', async () => {
		await expect(
			withBuildLock(() => {
				throw new Error('boom');
			}),
		).rejects.toThrow('boom');
		expect(existsSync(buildLockPath)).toBe(false);
	});
});
