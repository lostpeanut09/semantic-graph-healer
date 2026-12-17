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

/** The YAML block of one job, sliced out by its two-space `name:` header. */
function jobBlock(name: string): string {
	const content = workflow();
	const start = content.search(new RegExp(`^ {2}${name}:`, 'm'));
	expect(start, `job ${name} is missing from release.yml`).toBeGreaterThanOrEqual(0);
	const rest = content.slice(start + 1);
	const next = rest.search(/^ {2}[a-z][a-z-]*:\s*$/m);
	return next === -1 ? rest : rest.slice(0, next);
}

describe('release workflow (release.yml)', () => {
	it('.github/workflows/release.yml exists', () => {
		expect(existsSync(file)).toBe(true);
	});

	it('triggers on a tag push, not a release event', () => {
		const c = workflow();
		expect(c).toMatch(/on:\s*\n(\s+\w+:\s*\n)*\s+push:\s*\n\s+tags:/);
		const trigger = c.slice(0, c.indexOf('jobs:'));
		expect(trigger).not.toMatch(/^\s*release:/m);
	});

	it('declares least-privilege job permissions', () => {
		const c = workflow();
		expect(c).toMatch(/permissions:/);
		expect(c).toMatch(/contents:\s*write/);
		expect(c).toMatch(/id-token:\s*write/);
		expect(c).toMatch(/attestations:\s*write/);
	});

	it('runs dependency installs and the build in a read-only job without persisted credentials', () => {
		const build = jobBlock('build');
		expect(build).toContain('npm ci');
		expect(build).toContain('esbuild.config.mjs production');
		expect(build).toMatch(/contents:\s*read/);
		expect(build).not.toMatch(/contents:\s*write/);
		expect(build).not.toMatch(/id-token:\s*write/);
		expect(build).not.toMatch(/attestations:\s*write/);
		expect(build).toMatch(/persist-credentials:\s*false/);
	});

	it('keeps the write and attestation tokens in a release job that runs no dependency installs', () => {
		const release = jobBlock('release');
		expect(release).toMatch(/needs:\s*build/);
		expect(release).toMatch(/contents:\s*write/);
		expect(release).toMatch(/id-token:\s*write/);
		expect(release).toMatch(/attestations:\s*write/);
		expect(release).not.toContain('npm ci');
		expect(release).not.toContain('esbuild.config.mjs production');
		expect(release).toContain('actions/download-artifact@');
		expect(release).toContain('actions/attest@v4');
	});

	it('hands the built release assets from the build job to the release job as an artifact', () => {
		const c = workflow();
		expect(c).toContain('actions/upload-artifact@');
		expect(c).toMatch(/name:\s*release-assets/);
	});

	it('bounds each job with a timeout and serializes concurrent tag runs', () => {
		const c = workflow();
		expect(c).toMatch(/concurrency:\s*\n\s+group:/);
		expect(c).toMatch(/cancel-in-progress:\s*false/);
		expect(jobBlock('build')).toMatch(/timeout-minutes:\s*\d+/);
		expect(jobBlock('release')).toMatch(/timeout-minutes:\s*\d+/);
	});

	it('runs the release policy checklist against the built artifacts', () => {
		const c = workflow();
		const build = c.indexOf('esbuild.config.mjs production');
		const policy = c.indexOf('check-release-policy.mjs');
		expect(build).toBeGreaterThanOrEqual(0);
		expect(policy).toBeGreaterThan(build);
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

	it('makes draft creation re-runnable instead of failing on an existing release', () => {
		const line = workflow()
			.split('\n')
			.find((entry) => entry.includes('gh release create')) ?? '';
		expect(line).toMatch(/gh release view .*\|\|\s*gh release create/);
	});
});
