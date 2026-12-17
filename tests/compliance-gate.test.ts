import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = process.cwd();
const gate = join(root, 'checks', 'phase2-checks.ps1');

const gateScript = (): string => {
	if (!existsSync(gate)) expect.fail('checks/phase2-checks.ps1 does not exist');
	return readFileSync(gate, 'utf8');
};

const manifest = (): Record<string, unknown> => {
	const path = join(root, 'manifest.json');
	if (!existsSync(path)) expect.fail('manifest.json does not exist');
	return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
};

describe('compliance gate script (checks/phase2-checks.ps1)', () => {
	it('checks/phase2-checks.ps1 exists', () => {
		expect(existsSync(gate)).toBe(true);
	});

	it('LICENSE is present at project root', () => {
		expect(existsSync(join(root, 'LICENSE'))).toBe(true);
	});

	it('README contains GPL-3.0', () => {
		const r = join(root, 'README.md');
		if (!existsSync(r)) expect.fail('README.md does not exist');
		const c = readFileSync(r, 'utf8');
		expect(c).toMatch(/GPL-3\.0|GNU General Public License/);
	});

	it('README has no-network statement', () => {
		const r = join(root, 'README.md');
		if (!existsSync(r)) expect.fail('README.md does not exist');
		const c = readFileSync(r, 'utf8').toLowerCase();
		expect(c).toMatch(/no network|no-network|offline|local-only|local only/);
	});

	it('README states minAppVersion 1.13.2', () => {
		const r = join(root, 'README.md');
		if (!existsSync(r)) expect.fail('README.md does not exist');
		const c = readFileSync(r, 'utf8');
		expect(c).toContain('1.13.2');
	});

	it('derives the README floor from manifest.json instead of a literal', () => {
		const text = gateScript();
		expect(text).toMatch(/manifest\.json/);
		expect(text).toMatch(/\[regex\]::Escape/);
		expect(text).not.toContain('1\\.13\\.0');
	});

	it('.gitignore excludes test-vault/', () => {
		const g = join(root, '.gitignore');
		if (!existsSync(g)) expect.fail('.gitignore does not exist');
		const c = readFileSync(g, 'utf8');
		expect(c).toMatch(/test-vault/);
	});

	it('.gitignore excludes .planning/', () => {
		const g = join(root, '.gitignore');
		if (!existsSync(g)) expect.fail('.gitignore does not exist');
		const c = readFileSync(g, 'utf8');
		expect(c).toMatch(/\.planning/);
	});

	it('.gitignore excludes main.js', () => {
		const g = join(root, '.gitignore');
		if (!existsSync(g)) expect.fail('.gitignore does not exist');
		const c = readFileSync(g, 'utf8');
		expect(c).toMatch(/main\.js/);
	});

	it('.gitignore excludes node_modules', () => {
		const g = join(root, '.gitignore');
		if (!existsSync(g)) expect.fail('.gitignore does not exist');
		const c = readFileSync(g, 'utf8');
		expect(c).toMatch(/node_modules/);
	});
});

describe('gate script runs the whole quality chain', () => {
	it.each([
		['typecheck', 'tsc'],
		['lint', 'eslint'],
		['dead code', 'knip'],
		['test suite', 'vitest'],
		['build', 'esbuild'],
		['bundle size', 'check-bundle-size'],
	])('runs %s (%s)', (_label, command) => {
		expect(gateScript()).toContain(command);
	});

	it('references the INF-14 fail ceiling (5000000 bytes)', () => {
		expect(gateScript()).toContain('5000000');
	});

	it('has the negative-control switch', () => {
		expect(gateScript()).toContain('SkipNegativeControl');
	});

	it('resolves the project root with Split-Path', () => {
		expect(gateScript()).toContain('Split-Path');
	});

	it('pairs every check with a negative control', () => {
		const text = gateScript();
		const checks = text.match(/Invoke-Check -Name/g) ?? [];
		const controls = text.match(/Invoke-NegativeControl -Name/g) ?? [];
		expect(checks.length).toBeGreaterThanOrEqual(12);
		expect(controls.length).toBe(checks.length);
	});
});

describe('manifest contract (manifest.json)', () => {
	it('parses as JSON', () => {
		expect(() => manifest()).not.toThrow();
	});

	it('declares the plugin identity and desktop-only scope', () => {
		expect(manifest().id).toBe('semantic-graph-healer');
		expect(manifest().isDesktopOnly).toBe(true);
	});

	it('author is a string (PluginManifest.author)', () => {
		expect(typeof manifest().author).toBe('string');
	});

	it('declares no self-update fields', () => {
		expect(manifest()).not.toHaveProperty('updateURL');
		expect(manifest()).not.toHaveProperty('updateEndpoint');
	});

	it('minAppVersion is semver', () => {
		expect(manifest().minAppVersion).toMatch(/^\d+\.\d+\.\d+$/);
	});

	it('package.json description stays in sync with the manifest description', () => {
		const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
			description?: string;
		};
		expect(pkg.description).toBe(manifest().description);
	});
});
