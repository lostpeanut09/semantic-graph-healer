import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
// @ts-expect-error -- untyped ESM build script, intentionally outside the TS project
import { DEFAULT_CONFIG_DIR } from '../scripts/install-to-test-vault.mjs';

const root = process.cwd();
const readme = join(root, 'README.md');

describe('README.md compliance', () => {
	it('README.md exists at project root', () => {
		expect(existsSync(readme)).toBe(true);
	});

	it('contains GPL-3.0 license reference', () => {
		if (!existsSync(readme)) expect.fail('README.md does not exist');
		const c = readFileSync(readme, 'utf8');
		expect(c).toMatch(/GPL-3\.0|GNU General Public License/);
	});

	it('contains test-vault development statement', () => {
		if (!existsSync(readme)) expect.fail('README.md does not exist');
		const c = readFileSync(readme, 'utf8').toLowerCase();
		expect(c).toMatch(/test-vault|test vault/);
	});

	it('contains no-network statement', () => {
		if (!existsSync(readme)) expect.fail('README.md does not exist');
		const c = readFileSync(readme, 'utf8').toLowerCase();
		expect(c).toMatch(/no network|no-network|offline|local-only|local only/);
	});

	it('contains minAppVersion 1.13.0', () => {
		if (!existsSync(readme)) expect.fail('README.md does not exist');
		const c = readFileSync(readme, 'utf8');
		expect(c).toContain('1.13.0');
	});

	it('documents the test-vault development loop with hot reload and deploy', () => {
		if (!existsSync(readme)) expect.fail('README.md does not exist');
		const c = readFileSync(readme, 'utf8');
		expect(c).toMatch(/hot.?reload/i);
		expect(c).toContain('npm run deploy');
		expect(c).toContain(`test-vault/${DEFAULT_CONFIG_DIR}/plugins/semantic-graph-healer`);
		expect(c).toContain('TEST_VAULT_PLUGIN_DIR');
	});

	it('states that AI features are deferred and presents no AI provider as a current exception', () => {
		if (!existsSync(readme)) expect.fail('README.md does not exist');
		const c = readFileSync(readme, 'utf8');
		expect(c).toMatch(/ships no AI features|AI features (are|will be) deferred/i);
		expect(c).not.toMatch(/unless you explicitly configure/i);
	});
});
