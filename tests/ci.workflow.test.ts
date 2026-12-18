import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = process.cwd();
const path = (...p: string[]) => join(root, ...p);

describe('quality CI workflow (quality.yml)', () => {
	const file = path('.github', 'workflows', 'quality.yml');

	it('.github/workflows/quality.yml exists', () => {
		expect(existsSync(file)).toBe(true);
	});

	it('triggers on push or workflow_dispatch', () => {
		if (!existsSync(file)) expect.fail(file + ' does not exist');
		const c = readFileSync(file, 'utf8');
		expect(c).toMatch(/workflow_dispatch|^\s*push:|^\s*pull_request:/m);
	});

	it('uses Node 24 and 26 in matrix', () => {
		if (!existsSync(file)) expect.fail(file + ' does not exist');
		const c = readFileSync(file, 'utf8');
		expect(c).toMatch(/['"]24['"]/);
		expect(c).toMatch(/['"]26['"]/);
	});
	it('runs the matrix on ubuntu, windows and macos', () => {
		if (!existsSync(file)) expect.fail(file + ' does not exist');
		const c = readFileSync(file, 'utf8');
		for (const os of ['ubuntu-latest', 'windows-latest', 'macos-latest']) {
			expect(c, `matrix is missing ${os}`).toContain(os);
		}
	});
	it('resolves runs-on from the OS matrix axis', () => {
		if (!existsSync(file)) expect.fail(file + ' does not exist');
		const c = readFileSync(file, 'utf8');
		expect(c).toMatch(/runs-on:\s*\$\{\{\s*matrix\.os\s*\}\}/);
	});

	it('runs tsc typecheck', () => {
		if (!existsSync(file)) expect.fail(file + ' does not exist');
		const c = readFileSync(file, 'utf8');
		expect(c).toMatch(/tsc\s|typecheck|npm run build|npm run typecheck/);
	});

	it('runs eslint', () => {
		if (!existsSync(file)) expect.fail(file + ' does not exist');
		const c = readFileSync(file, 'utf8');
		expect(c).toMatch(/eslint/);
	});

	it('runs knip', () => {
		if (!existsSync(file)) expect.fail(file + ' does not exist');
		const c = readFileSync(file, 'utf8');
		expect(c).toMatch(/knip/);
	});

	it('runs vitest', () => {
		if (!existsSync(file)) expect.fail(file + ' does not exist');
		const c = readFileSync(file, 'utf8');
		expect(c).toMatch(/vitest/);
	});

	it('gates the bundle size after the build', () => {
		if (!existsSync(file)) expect.fail(file + ' does not exist');
		const c = readFileSync(file, 'utf8');
		const build = c.indexOf('esbuild.config.mjs production');
		const gate = c.indexOf('check-bundle-size.mjs');
		expect(build).toBeGreaterThanOrEqual(0);
		expect(gate).toBeGreaterThan(build);
	});
	it('uploads a coverage artifact per OS and Node leg', () => {
		if (!existsSync(file)) expect.fail(file + ' does not exist');
		const c = readFileSync(file, 'utf8');
		expect(c).toMatch(/uses:\s*actions\/upload-artifact@v4/);
		expect(c).toMatch(
			/name:\s*coverage-\$\{\{\s*matrix\.os\s*\}\}-\$\{\{\s*matrix\.node-version\s*\}\}/,
		);
		expect(c).toMatch(/path:\s*coverage\/?\r?(\n|$)/);
		expect(c).toMatch(/if-no-files-found:\s*ignore/);
		const vitest = c.indexOf('npx vitest run --coverage');
		const artifact = c.indexOf('actions/upload-artifact');
		expect(vitest).toBeGreaterThanOrEqual(0);
		expect(artifact).toBeGreaterThan(vitest);
	});
	it('bounds the job with a timeout, least-privilege permissions and concurrency', () => {
		if (!existsSync(file)) expect.fail(file + ' does not exist');
		const c = readFileSync(file, 'utf8');
		expect(c).toMatch(/timeout-minutes:\s*\d+/);
		expect(c).toMatch(/permissions:\s*\n\s*contents:\s*read/);
		expect(c).toMatch(/concurrency:\s*\n\s*group:/);
		expect(c).toMatch(/cancel-in-progress:\s*true/);
	});
});
