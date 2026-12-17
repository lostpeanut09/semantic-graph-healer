import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
// @ts-expect-error -- untyped ESM build script, intentionally outside the TS project
import * as rawVersionSync from '../../scripts/check-version-sync.mjs';

type VersionSync = {
	readVersions: (options?: { root?: string }) => {
		packageVersion: string;
		manifestVersion: string;
		versions: Record<string, string>;
	};
	checkVersionSync: (options?: { root?: string; tag?: string }) => {
		ok: boolean;
		problems: string[];
	};
};

const { readVersions, checkVersionSync } = rawVersionSync as unknown as VersionSync;

const SCRIPT = resolve(dirname(fileURLToPath(import.meta.url)), '../../scripts/check-version-sync.mjs');

const roots: string[] = [];

type Fixture = Partial<
	Record<'package.json' | 'manifest.json' | 'versions.json' | 'README.md', string | undefined>
>;

// The manifest floor is the source of truth; every fixture states it once.
const FLOOR = '1.13.2';

function fixture(overrides: Fixture = {}): string {
	const root = mkdtempSync(join(tmpdir(), 'version-sync-'));
	roots.push(root);
	const files: Record<string, string | undefined> = {
		'package.json': JSON.stringify({ version: '1.0.0' }),
		'manifest.json': JSON.stringify({ version: '1.0.0', minAppVersion: FLOOR }),
		'versions.json': JSON.stringify({ '1.0.0': FLOOR }),
		'README.md': `- \`minAppVersion\`: **${FLOOR}**\n`,
		...overrides,
	};
	for (const [file, content] of Object.entries(files)) {
		if (content !== undefined) writeFileSync(join(root, file), content);
	}
	return root;
}

afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('check-version-sync', () => {
	it('readVersions reads all three sources', () => {
		expect(readVersions({ root: fixture() })).toEqual({
			packageVersion: '1.0.0',
			manifestVersion: '1.0.0',
			versions: { '1.0.0': FLOOR },
		});
	});

	it('accepts a consistent tree', () => {
		expect(checkVersionSync({ root: fixture() })).toEqual({ ok: true, problems: [] });
	});

	it('reports a manifest/package disagreement naming both files', () => {
		const root = fixture({ 'manifest.json': JSON.stringify({ version: '1.0.1', minAppVersion: FLOOR }) });
		const { ok, problems } = checkVersionSync({ root });
		expect(ok).toBe(false);
		expect(problems.join('\n')).toMatch(/manifest\.json/);
		expect(problems.join('\n')).toMatch(/package\.json/);
	});

	it('reports a versions.json entry missing for the manifest version', () => {
		const root = fixture({ 'versions.json': JSON.stringify({ '0.9.0': FLOOR }) });
		const { ok, problems } = checkVersionSync({ root });
		expect(ok).toBe(false);
		expect(problems.join('\n')).toMatch(/versions\.json/);
		expect(problems.join('\n')).toMatch(/1\.0\.0/);
	});

	it('reports a versions.json value that disagrees with manifest.minAppVersion', () => {
		const root = fixture({ 'versions.json': JSON.stringify({ '1.0.0': '9.9.9' }) });
		const { ok, problems } = checkVersionSync({ root });
		expect(ok).toBe(false);
		expect(problems.join('\n')).toMatch(/versions\.json/);
		expect(problems.join('\n')).toMatch(/1\.13/);
	});

	it('rejects a manifest version that is not strict x.y.z', () => {
		const root = fixture({
			'manifest.json': JSON.stringify({ version: '1.0.0-beta.1', minAppVersion: FLOOR }),
		});
		const { ok, problems } = checkVersionSync({ root });
		expect(ok).toBe(false);
		expect(problems.join('\n')).toMatch(/semver|x\.y\.z/);
	});

	it('rejects a tag that disagrees with manifest.json', () => {
		const { ok, problems } = checkVersionSync({ root: fixture(), tag: '1.0.1' });
		expect(ok).toBe(false);
		expect(problems.join('\n')).toMatch(/tag/);
	});

	it('accepts a matching tag without the v prefix', () => {
		expect(checkVersionSync({ root: fixture(), tag: '1.0.0' }).ok).toBe(true);
	});

	it('rejects a tag carrying a v prefix', () => {
		const { ok, problems } = checkVersionSync({ root: fixture(), tag: 'v1.0.0' });
		expect(ok).toBe(false);
		expect(problems.join('\n')).toMatch(/tag/);
	});

	it('ignores the tag check when the tag is empty (workflow_dispatch)', () => {
		expect(checkVersionSync({ root: fixture(), tag: '' })).toEqual({ ok: true, problems: [] });
	});

	it('reports a README claim that disagrees with manifest.minAppVersion', () => {
		const root = fixture({ 'README.md': '- `minAppVersion`: **1.13.1**\n' });
		const { ok, problems } = checkVersionSync({ root });
		expect(ok).toBe(false);
		expect(problems.join('\n')).toMatch(/README/);
	});

	it('checks every README claim, not only the first', () => {
		const root = fixture({
			'README.md': `- \`minAppVersion\`: **${FLOOR}**\n\nLater: \`minAppVersion\`: **1.14.5**\n`,
		});
		const { ok, problems } = checkVersionSync({ root });
		expect(ok).toBe(false);
		expect(problems.join('\n')).toMatch(/README/);
		expect(problems.join('\n')).toMatch(/1\.14\.5/);
	});

	it('accepts repeated README claims when all agree with the manifest', () => {
		const root = fixture({
			'README.md': `- \`minAppVersion\`: **${FLOOR}**\n\nAgain: \`minAppVersion\`: **${FLOOR}**\n`,
		});
		expect(checkVersionSync({ root })).toEqual({ ok: true, problems: [] });
	});

	it('reports a missing README.md as a named problem, not a crash', () => {
		const root = fixture({ 'README.md': undefined });
		const { ok, problems } = checkVersionSync({ root });
		expect(ok).toBe(false);
		expect(problems[0]).toMatch(/README\.md/);
	});

	it('fails with a named error when a version file is missing', () => {
		const root = fixture({ 'manifest.json': undefined });
		try {
			readVersions({ root });
			expect.fail('readVersions should throw');
		} catch (error) {
			expect((error as Error).name).toBe('VersionFileError');
			expect((error as Error).message).toContain('manifest.json');
		}
		const { ok, problems } = checkVersionSync({ root });
		expect(ok).toBe(false);
		expect(problems[0]).toMatch(/manifest\.json/);
	});

	it('fails when a version file is not valid JSON', () => {
		const root = fixture({ 'versions.json': 'not json' });
		expect(() => readVersions({ root })).toThrow(/versions\.json/);
	});

	it('the real repository tree is in sync', () => {
		expect(checkVersionSync()).toEqual({ ok: true, problems: [] });
	});
});

describe('check-version-sync CLI tag parsing', () => {
	function runCli(root: string, args: string[]) {
		return spawnSync(process.execPath, [SCRIPT, ...args], {
			cwd: root,
			encoding: 'utf8',
		});
	}

	it('exits 1 with a usage error when --tag has no value', () => {
		const result = runCli(fixture(), ['--tag']);
		expect(result.status).toBe(1);
		expect(result.stderr).toMatch(/--tag|usage/i);
	});

	it('exits 1 with a usage error when --tag= is empty', () => {
		const result = runCli(fixture(), ['--tag=']);
		expect(result.status).toBe(1);
		expect(result.stderr).toMatch(/--tag|usage/i);
	});

	it('accepts --tag=<matching version>', () => {
		const result = runCli(fixture(), ['--tag=1.0.0']);
		expect(result.status, result.stderr).toBe(0);
	});

	it('rejects --tag=<mismatched version> instead of silently skipping the check', () => {
		const result = runCli(fixture(), ['--tag=1.0.1']);
		expect(result.status).toBe(1);
		expect(result.stderr).toMatch(/tag/);
	});

	it('still accepts the space-separated --tag <version> form', () => {
		const result = runCli(fixture(), ['--tag', '1.0.0']);
		expect(result.status, result.stderr).toBe(0);
	});
});
