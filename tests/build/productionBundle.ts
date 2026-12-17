import { spawnSync } from 'node:child_process';
import {
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readFileSync,
	rmSync,
	statSync,
	writeSync,
} from 'node:fs';
import { join } from 'node:path';

/**
 * Serialized access to the shared production build artifact.
 *
 * Two suites (bundleSmoke, bundleLoad) each build the same `main.js` and
 * `bundle-metafile.json`, and vitest runs test files in parallel workers - a
 * read can land mid-write (the flake the retry in bundleLoad used to mask).
 * Instead of retrying, every build AND every read of the artifact happens
 * under one cross-process file lock, and the bytes are snapshotted into memory
 * before the lock is released. Whichever suite runs second rebuilds after the
 * first has finished reading, so no reader ever observes a partial write.
 */

export type Metafile = {
	outputs: Record<string, { inputs: Record<string, unknown> }>;
};

export type ProductionBundle = {
	source: string;
	metafile: Metafile;
};

/** Repo root: process.cwd() under vitest (import.meta.url is an http URL in jsdom). */
const repoRoot = process.cwd();
const cacheDir = join(repoRoot, 'node_modules', '.cache');

/** Exported so the lock primitive's tests can inspect and age it. */
export const buildLockPath = join(cacheDir, 'sgh-production-build.lock');

/** A lock older than this is assumed abandoned (no build legitimately runs this long). */
const STALE_LOCK_MS = 10 * 60_000;
/** Give up rather than hang a worker forever when the holder never releases. */
const ACQUIRE_DEADLINE_MS = 5 * 60_000;
const POLL_MS = 100;

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => window.setTimeout(resolve, ms));
}

function holderMayBeDead(): boolean {
	try {
		const pid = Number.parseInt(readFileSync(buildLockPath, 'utf8').trim(), 10);
		if (!Number.isInteger(pid) || pid <= 0) return false;
		process.kill(pid, 0);
		return false;
	} catch (error) {
		// ESRCH: the holder is gone. EPERM: alive under another user - keep waiting.
		return (error as NodeJS.ErrnoException).code === 'ESRCH';
	}
}

async function acquireBuildLock(): Promise<void> {
	mkdirSync(cacheDir, { recursive: true });
	const deadline = Date.now() + ACQUIRE_DEADLINE_MS;
	for (;;) {
		try {
			const fd = openSync(buildLockPath, 'wx');
			try {
				writeSync(fd, `${process.pid}\n`);
			} finally {
				closeSync(fd);
			}
			return;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
			const stale =
				existsSync(buildLockPath) &&
				(Date.now() - statSync(buildLockPath).mtimeMs > STALE_LOCK_MS || holderMayBeDead());
			if (stale) {
				rmSync(buildLockPath, { force: true });
				continue;
			}
			if (Date.now() >= deadline) {
				throw new Error(`timed out waiting for the production build lock at ${buildLockPath}`);
			}
			await sleep(POLL_MS);
		}
	}
}

/** Runs `section` while holding the cross-process build lock. */
export async function withBuildLock<T>(section: () => T | Promise<T>): Promise<T> {
	await acquireBuildLock();
	try {
		return await section();
	} finally {
		rmSync(buildLockPath, { force: true });
	}
}

/**
 * Builds the production bundle once and returns a coherent in-memory snapshot
 * of `main.js` and the esbuild metafile.
 */
export async function buildAndReadProductionBundle(): Promise<ProductionBundle> {
	return withBuildLock(() => {
		const result = spawnSync(process.execPath, ['esbuild.config.mjs', 'production'], {
			cwd: repoRoot,
			encoding: 'utf8',
			timeout: 300_000,
		});
		if (result.status !== 0) {
			throw new Error(
				`production build failed (exit ${result.status}):\n${result.stderr || result.stdout}`,
			);
		}
		const source = readFileSync(join(repoRoot, 'main.js'), 'utf8');
		const metafile = JSON.parse(
			readFileSync(join(repoRoot, 'bundle-metafile.json'), 'utf8'),
		) as Metafile;
		return { source, metafile };
	});
}
