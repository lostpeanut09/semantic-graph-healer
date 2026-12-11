import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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

const roots: string[] = [];

type Fixture = Partial<
	Record<'package.json' | 'manifest.json' | 'versions.json', string | undefined>
>;

function fixture(overrides: Fixture = {}): string {
	const root = mkdtempSync(join(tmpdir(), 'version-sync-'));
	roots.push(root);
	const files: Record<string, string | undefined> = {
		'package.json': JSON.stringify({ version: '1.0.0' }),
		'manifest.json': JSON.stringify({ version: '1.0.0' }),
		'versions.json': JSON.stringify({ '1.0.0': '1.13.0' }),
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
			versions: { '1.0.0': '1.13.0' },
		});
	});

	it('accepts a consistent tree', () => {
		expect(checkVersionSync({ root: fixture() })).toEqual({ ok: true, problems: [] });
	});

	it('reports a manifest/package disagreement naming both files', () => {
		const root = fixture({ 'manifest.json': JSON.stringify({ version: '1.0.1' }) });
		const { ok, problems } = checkVersionSync({ root });
		expect(ok).toBe(false);
		expect(problems.join('\n')).toMatch(/manifest\.json/);
		expect(problems.join('\n')).toMatch(/package\.json/);
	});

	it('reports a versions.json entry missing for the manifest version', () => {
		const root = fixture({ 'versions.json': JSON.stringify({ '0.9.0': '1.13.0' }) });
		const { ok, problems } = checkVersionSync({ root });
		expect(ok).toBe(false);
		expect(problems.join('\n')).toMatch(/versions\.json/);
		expect(problems.join('\n')).toMatch(/1\.0\.0/);
	});

	it('rejects a tag that disagrees with manifest.json', () => {
		const { ok, problems } = checkVersionSync({ root: fixture(), tag: 'v1.0.1' });
		expect(ok).toBe(false);
		expect(problems.join('\n')).toMatch(/tag/);
	});

	it('accepts a matching tag with or without the v prefix', () => {
		const root = fixture();
		expect(checkVersionSync({ root, tag: 'v1.0.0' }).ok).toBe(true);
		expect(checkVersionSync({ root, tag: '1.0.0' }).ok).toBe(true);
	});

	it('ignores the tag check when the tag is empty (workflow_dispatch)', () => {
		expect(checkVersionSync({ root: fixture(), tag: '' })).toEqual({ ok: true, problems: [] });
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
