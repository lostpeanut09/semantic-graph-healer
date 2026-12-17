import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Failure-injection for the atomic write path: a rename into the named file
 * throws, so the multi-file update can be interrupted between its two replaces
 * on every platform (a chmod-based simulation only fails on Windows).
 */
const failRenameTo = vi.hoisted(() => ({ current: '' }));

vi.mock('node:fs', async (importOriginal) => {
	const actual = await importOriginal<typeof import('node:fs')>();
	return {
		...actual,
		renameSync: (from: string, to: string) => {
			if (failRenameTo.current !== '' && to.endsWith(failRenameTo.current)) {
				throw Object.assign(new Error(`EPERM: simulated rename failure for ${to}`), {
					code: 'EPERM',
				});
			}
			return actual.renameSync(from, to);
		},
	};
});

// @ts-expect-error -- untyped ESM build script, intentionally outside the TS project
import * as rawVersionBump from '../../version-bump.mjs';

type VersionBump = {
	VersionBumpError: new (...args: never[]) => Error;
	bumpVersion: (options: { root: string; targetVersion: string }) => {
		changed: boolean;
		version: string;
	};
};

const { VersionBumpError, bumpVersion } = rawVersionBump as unknown as VersionBump;

const FLOOR = '1.13.2';
const roots: string[] = [];

function fixture(): string {
	const root = mkdtempSync(join(tmpdir(), 'version-bump-atomic-'));
	roots.push(root);
	writeFileSync(
		join(root, 'manifest.json'),
		JSON.stringify({ id: 'semantic-graph-healer', version: '1.0.0', minAppVersion: FLOOR }),
	);
	writeFileSync(join(root, 'versions.json'), JSON.stringify({ '1.0.0': FLOOR }));
	return root;
}

function read(root: string, file: string): string {
	return readFileSync(join(root, file), 'utf8');
}

afterEach(() => {
	failRenameTo.current = '';
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('bumpVersion: atomic multi-file write', () => {
	it('leaves the version contract untouched when versions.json cannot be replaced', () => {
		const root = fixture();
		const manifestBefore = read(root, 'manifest.json');
		const versionsBefore = read(root, 'versions.json');
		failRenameTo.current = 'versions.json';

		const error = (() => {
			try {
				bumpVersion({ root, targetVersion: '1.0.1' });
			} catch (thrown) {
				return thrown;
			}
			return undefined;
		})();

		expect(error).toBeInstanceOf(VersionBumpError);
		expect((error as Error).message).toMatch(/git checkout|inconsistent/i);
		expect(read(root, 'manifest.json')).toBe(manifestBefore);
		expect(read(root, 'versions.json')).toBe(versionsBefore);
	});

	it('restores versions.json when manifest.json cannot be replaced', () => {
		const root = fixture();
		const manifestBefore = read(root, 'manifest.json');
		const versionsBefore = read(root, 'versions.json');
		failRenameTo.current = 'manifest.json';

		expect(() => bumpVersion({ root, targetVersion: '1.0.1' })).toThrow(VersionBumpError);
		expect(read(root, 'manifest.json')).toBe(manifestBefore);
		expect(read(root, 'versions.json')).toBe(versionsBefore);
	});

	it('leaves no staging files behind after a successful bump', () => {
		const root = fixture();
		expect(bumpVersion({ root, targetVersion: '1.0.1' })).toEqual({
			changed: true,
			version: '1.0.1',
		});
		expect(readdirSync(root).sort()).toEqual(['manifest.json', 'versions.json']);
		expect(JSON.parse(read(root, 'versions.json'))).toEqual({ '1.0.0': FLOOR, '1.0.1': FLOOR });
	});
});
