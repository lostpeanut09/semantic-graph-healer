import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
// @ts-expect-error -- untyped ESM build script, intentionally outside the TS project
import * as rawVersionBump from '../../version-bump.mjs';

type VersionBump = {
	REPO_ROOT: string;
	VersionBumpError: new (...args: never[]) => Error;
	bumpVersion: (options: { root: string; targetVersion: string }) => {
		changed: boolean;
		version: string;
	};
};

const { REPO_ROOT, VersionBumpError, bumpVersion } = rawVersionBump as unknown as VersionBump;

const SCRIPT = resolve(dirname(fileURLToPath(import.meta.url)), '../../version-bump.mjs');
const REPO_ROOT_FROM_TEST = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

const FLOOR = '1.13.2';
const roots: string[] = [];

function fixture(overrides: Record<string, string | undefined> = {}): string {
	const root = mkdtempSync(join(tmpdir(), 'version-bump-'));
	roots.push(root);
	const files: Record<string, string | undefined> = {
		'package.json': JSON.stringify({ name: 'semantic-graph-healer', version: '1.0.0' }),
		'manifest.json': JSON.stringify({
			id: 'semantic-graph-healer',
			version: '1.0.0',
			minAppVersion: FLOOR,
		}),
		'versions.json': JSON.stringify({ '1.0.0': FLOOR }),
		...overrides,
	};
	for (const [file, content] of Object.entries(files)) {
		if (content !== undefined) writeFileSync(join(root, file), content);
	}
	return root;
}

function read(root: string, file: string): unknown {
	return JSON.parse(readFileSync(join(root, file), 'utf8'));
}

function catchError(run: () => unknown): unknown {
	try {
		run();
	} catch (error) {
		return error;
	}
	return undefined;
}

afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('bumpVersion', () => {
	it('bumps manifest.version and maps the new version to minAppVersion', () => {
		const root = fixture();
		expect(bumpVersion({ root, targetVersion: '1.0.1' })).toEqual({
			changed: true,
			version: '1.0.1',
		});
		expect(read(root, 'manifest.json')).toMatchObject({ version: '1.0.1', minAppVersion: FLOOR });
		expect(read(root, 'versions.json')).toEqual({ '1.0.0': FLOOR, '1.0.1': FLOOR });
	});

	it('never writes package.json (npm version already bumped it)', () => {
		const root = fixture();
		const before = readFileSync(join(root, 'package.json'), 'utf8');
		bumpVersion({ root, targetVersion: '1.0.1' });
		expect(readFileSync(join(root, 'package.json'), 'utf8')).toBe(before);
	});

	it('is idempotent: a target equal to the current version leaves files unchanged', () => {
		const root = fixture();
		const manifestBefore = readFileSync(join(root, 'manifest.json'), 'utf8');
		const versionsBefore = readFileSync(join(root, 'versions.json'), 'utf8');
		expect(bumpVersion({ root, targetVersion: '1.0.0' })).toEqual({
			changed: false,
			version: '1.0.0',
		});
		expect(readFileSync(join(root, 'manifest.json'), 'utf8')).toBe(manifestBefore);
		expect(readFileSync(join(root, 'versions.json'), 'utf8')).toBe(versionsBefore);
	});

	it('repairs a missing versions entry when the manifest is already at the target', () => {
		const root = fixture({ 'versions.json': JSON.stringify({}) });
		expect(bumpVersion({ root, targetVersion: '1.0.0' })).toEqual({
			changed: true,
			version: '1.0.0',
		});
		expect(read(root, 'versions.json')).toEqual({ '1.0.0': FLOOR });
	});

	it('repairs a wrong versions mapping when the manifest is already at the target', () => {
		const root = fixture({ 'versions.json': JSON.stringify({ '1.0.0': '9.9.9' }) });
		expect(bumpVersion({ root, targetVersion: '1.0.0' }).changed).toBe(true);
		expect(read(root, 'versions.json')).toEqual({ '1.0.0': FLOOR });
	});

	it('rejects a prerelease target with a named error (strict x.y.z only)', () => {
		const root = fixture();
		const error = catchError(() => bumpVersion({ root, targetVersion: '1.0.1-preview.1' }));
		expect(error).toBeInstanceOf(VersionBumpError);
		expect((error as Error).name).toBe('VersionBumpError');
		expect((error as Error).message).toMatch(/x\.y\.z|semver/);
	});

	it('does not touch files when it rejects the target', () => {
		const root = fixture();
		const manifestBefore = readFileSync(join(root, 'manifest.json'), 'utf8');
		expect(() => bumpVersion({ root, targetVersion: 'nope' })).toThrow(VersionBumpError);
		expect(readFileSync(join(root, 'manifest.json'), 'utf8')).toBe(manifestBefore);
	});

	it.each(['manifest.json', 'versions.json'])('names %s when the file is missing', (file) => {
		const root = fixture({ [file]: undefined });
		const error = catchError(() => bumpVersion({ root, targetVersion: '1.0.1' }));
		expect(error).toBeInstanceOf(VersionBumpError);
		expect((error as Error).name).toBe('VersionBumpError');
		expect((error as Error).message).toContain(file);
	});
});

describe('version-bump CLI', () => {
	it('resolves the repository root from the script location, not the cwd', () => {
		expect(REPO_ROOT).toBe(REPO_ROOT_FROM_TEST);
	});

	it('exits 1 with a named error when npm_package_version is absent and touches no file', () => {
		const manifestBefore = readFileSync(join(REPO_ROOT, 'manifest.json'), 'utf8');
		const versionsBefore = readFileSync(join(REPO_ROOT, 'versions.json'), 'utf8');
		const env = Object.fromEntries(
			Object.entries(process.env).filter(
				([key]) => key.toLowerCase() !== 'npm_package_version',
			),
		);
		const result = spawnSync(process.execPath, [SCRIPT], {
			cwd: tmpdir(),
			env,
			encoding: 'utf8',
		});
		expect(result.status).toBe(1);
		expect(result.stderr).toMatch(/VersionBumpError|npm_package_version/);
		expect(readFileSync(join(REPO_ROOT, 'manifest.json'), 'utf8')).toBe(manifestBefore);
		expect(readFileSync(join(REPO_ROOT, 'versions.json'), 'utf8')).toBe(versionsBefore);
	});

	it('writes manifest.json and versions.json through the CLI success path', () => {
		const root = fixture();
		const inherited = Object.fromEntries(
			Object.entries(process.env).filter(
				([key]) => !/^(npm_package_version|version_bump_root)$/i.test(key),
			),
		);
		const result = spawnSync(process.execPath, [SCRIPT], {
			cwd: tmpdir(),
			env: { ...inherited, npm_package_version: '1.0.1', VERSION_BUMP_ROOT: root },
			encoding: 'utf8',
		});
		expect(result.status, result.stderr).toBe(0);
		expect(result.stdout).toMatch(/version-bump:/);
		expect(read(root, 'manifest.json')).toMatchObject({ version: '1.0.1' });
		expect(read(root, 'versions.json')).toEqual({ '1.0.0': FLOOR, '1.0.1': FLOOR });
	});
});
