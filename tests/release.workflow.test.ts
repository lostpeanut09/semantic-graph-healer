import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = process.cwd();
const path = (...p: string[]) => join(root, ...p);
const file = path('.github', 'workflows', 'release.yml');

function workflow(): string {
	if (!existsSync(file)) expect.fail(file + ' does not exist');
	return readFileSync(file, 'utf8');
}

describe('release workflow (release.yml)', () => {
	it('.github/workflows/release.yml exists', () => {
		expect(existsSync(file)).toBe(true);
	});

	it('triggers on a tag push, not a release event', () => {
		const c = workflow();
		expect(c).toMatch(/on:\s*\n(\s+\w+:\s*\n)*\s+push:\s*\n\s+tags:/);
		expect(c).not.toMatch(/^\s*release:/m);
	});

	it('declares least-privilege job permissions', () => {
		const c = workflow();
		expect(c).toMatch(/permissions:/);
		expect(c).toMatch(/contents:\s*write/);
		expect(c).toMatch(/id-token:\s*write/);
		expect(c).toMatch(/attestations:\s*write/);
	});

	it('checks out, sets up Node 24 with npm cache, and installs from the lockfile', () => {
		const c = workflow();
		expect(c).toContain('actions/checkout@');
		expect(c).toContain('actions/setup-node@');
		expect(c).toMatch(/node-version:\s*'24'/);
		expect(c).toMatch(/cache:\s*'npm'/);
		expect(c).toContain('npm ci');
	});

	it('runs the version-sync gate with the exact tag before the build', () => {
		const c = workflow();
		const gate = c.indexOf('check-version-sync.mjs --tag');
		const build = c.indexOf('esbuild.config.mjs production');
		expect(gate).toBeGreaterThanOrEqual(0);
		expect(build).toBeGreaterThanOrEqual(0);
		expect(gate).toBeLessThan(build);
		expect(c).toMatch(/check-version-sync\.mjs --tag "\$\{GITHUB_REF#refs\/tags\/\}"/);
	});

	it('attests all three release assets', () => {
		const c = workflow();
		expect(c).toContain('actions/attest@v4');
		expect(c).toMatch(
			/subject-path:\s*\|\s*\n\s+main\.js\s*\n\s+manifest\.json\s*\n\s+styles\.css/,
		);
	});

	it('creates a draft release with gh, the three assets, and the token', () => {
		const c = workflow();
		const create = c.indexOf('gh release create');
		expect(create).toBeGreaterThanOrEqual(0);
		const line = c.slice(create, c.indexOf('\n', create));
		expect(line).toContain('--draft');
		expect(line).toContain('--title');
		expect(line).toContain('main.js');
		expect(line).toContain('manifest.json');
		expect(line).toContain('styles.css');
		expect(c).toMatch(/GITHUB_TOKEN:\s*"?\$\{\{\s*secrets\.GITHUB_TOKEN\s*\}\}"?/);
	});

	it('does not use the archived upload-release-asset action', () => {
		expect(workflow()).not.toContain('upload-release-asset');
	});
});
