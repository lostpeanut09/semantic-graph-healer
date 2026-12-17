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

	it('contains minAppVersion 1.13.2', () => {
		if (!existsSync(readme)) expect.fail('README.md does not exist');
		const c = readFileSync(readme, 'utf8');
		expect(c).toContain('1.13.2');
	});

	it('documents the test-vault development loop with hot reload and deploy', () => {
		if (!existsSync(readme)) expect.fail('README.md does not exist');
		const c = readFileSync(readme, 'utf8');
		expect(c).toMatch(/hot.?reload/i);
		expect(c).toContain('npm run deploy');
		expect(c).toContain(`test-vault/${DEFAULT_CONFIG_DIR}/plugins/semantic-graph-healer`);
		expect(c).toContain('TEST_VAULT_PLUGIN_DIR');
	});

	it('states the shipped AI posture accurately: opt-in routes named, no stale no-AI claim', () => {
		if (!existsSync(readme)) expect.fail('README.md does not exist');
		const c = readFileSync(readme, 'utf8');
		expect(c).not.toMatch(/ships no AI features/i);
		expect(c).toMatch(/AI and network use/);
		expect(c).toMatch(/no provider configured/i);
	});
});

describe('README.md automation and URI contract', () => {
	it('documents the obsidian://sgh namespace, op verbs and the reserved action field', () => {
		if (!existsSync(readme)) expect.fail('README.md does not exist');
		const c = readFileSync(readme, 'utf8');
		expect(c).toContain('obsidian://sgh');
		expect(c).toContain('op=analyze');
		for (const verb of ['analyze', 'suggestions', 'metrics', 'execute', 'undo']) {
			expect(c).toMatch(new RegExp(`\\b${verb}\\b`));
		}
		expect(c).toContain('action=sgh');
		expect(c).toMatch(/reserves the `action` field/i);
	});

	it('documents every accepted URI parameter', () => {
		if (!existsSync(readme)) expect.fail('README.md does not exist');
		const c = readFileSync(readme, 'utf8');
		for (const param of ['`vault`', '`output`', '`finding`', '`detector`', '`minConfidence`', '`limit`', '`batch`']) {
			expect(c).toContain(param);
		}
	});

	it('states unknown/extra parameters are rejected with no execution', () => {
		if (!existsSync(readme)) expect.fail('README.md does not exist');
		const c = readFileSync(readme, 'utf8');
		expect(c).toMatch(/unknown or extra parameters are rejected/i);
		expect(c).toMatch(/nothing runs|no execution/i);
	});

	it('documents the five-method automation facade and its commands', () => {
		if (!existsSync(readme)) expect.fail('README.md does not exist');
		const c = readFileSync(readme, 'utf8');
		expect(c).toContain('semantic-graph-healer');
		expect(c).toContain('.automation');
		for (const method of ['runAnalysis', 'getSuggestions', 'getMetrics', 'executeBatch', 'undoBatch']) {
			expect(c).toContain(method);
		}
		expect(c).toMatch(/JSON-serializable/i);
		expect(c).toMatch(/typed `Result`/i);
		expect(c).toMatch(/no plan id is exposed before/i);
		expect(c).toContain('sgh-run-analysis');
		expect(c).toContain('sgh-export-analysis-json');
	});

	it('documents the security and output contract', () => {
		if (!existsSync(readme)) expect.fail('README.md does not exist');
		const c = readFileSync(readme, 'utf8');
		expect(c).toContain('.sgh/');
		expect(c).toMatch(/hidden/i);
		expect(c).toContain('.json');
		expect(c).toMatch(/local-only/i);
		expect(c).toMatch(/vault adapter/i);
		expect(c).toMatch(/in-app confirmation dialog/i);
		expect(c).toMatch(/cancelling it changes nothing/i);
		expect(c).toMatch(/URI alone never mutates the vault/i);
		expect(c).toMatch(/`token`, `planId` and `confirm` parameters are never accepted/i);
		expect(c).toMatch(/read-only verbs .* are unauthenticated/i);
		expect(c).toMatch(/no settings and no secrets/i);
		expect(c).toMatch(/no x-callback/i);
	});
});

/** The text of the `## <heading>` section, from its heading line to the next h2. */
function section(doc: string, heading: string): string {
	const lines = doc.split('\n');
	const start = lines.findIndex((line) => line.trim() === `## ${heading}`);
	if (start < 0) return '';
	const end = lines.findIndex((line, index) => index > start && /^##\s/.test(line));
	return lines.slice(start, end < 0 ? undefined : end).join('\n');
}

describe('README.md privacy and installation', () => {
	it('has a consolidated Privacy section: what leaves the device, when, and what is stored locally', () => {
		if (!existsSync(readme)) expect.fail('README.md does not exist');
		const privacy = section(readFileSync(readme, 'utf8'), 'Privacy');
		expect(privacy, 'README has no ## Privacy section').not.toBe('');
		expect(privacy).toMatch(/no telemetry/i);
		expect(privacy).toMatch(/no analytics/i);
		expect(privacy).toMatch(/no ads/i);
		expect(privacy).toMatch(/data stays on (your|the) device/i);
		// Exactly what leaves the device and when.
		expect(privacy).toMatch(/provider/i);
		expect(privacy).toMatch(/SHA-256/);
		expect(privacy).toMatch(/Hugging Face/);
		expect(privacy).toMatch(/System-1/);
		// What is stored locally.
		expect(privacy).toMatch(/\.sgh\//);
		expect(privacy).toMatch(/data\.json/);
		expect(privacy).toMatch(/IndexedDB/);
		expect(privacy).toMatch(/SecretStorage|keychain/i);
		expect(privacy).toMatch(/contact/i);
	});

	it('states the formal telemetry-none disclosure line', () => {
		if (!existsSync(readme)) expect.fail('README.md does not exist');
		const c = readFileSync(readme, 'utf8');
		expect(c).toMatch(/Telemetry: none/i);
		expect(c).toMatch(/no analytics/i);
		expect(c).toMatch(/no crash reporting/i);
		expect(c).toMatch(/no usage metrics/i);
	});

	it('has an Installation section with the community-plugins path and the BRAT beta path', () => {
		if (!existsSync(readme)) expect.fail('README.md does not exist');
		const install = section(readFileSync(readme, 'utf8'), 'Installation');
		expect(install, 'README has no ## Installation section').not.toBe('');
		expect(install).toMatch(/community plugins/i);
		expect(install).toMatch(/BRAT/);
		expect(install).toContain('lostpeanut09/semantic-graph-healer');
	});
});

describe('README.md optional integrations', () => {
	it('documents the three optional integrations with their tested pins', () => {
		if (!existsSync(readme)) expect.fail('README.md does not exist');
		const c = readFileSync(readme, 'utf8');
		for (const pin of ['Datacore', '0.1.29', 'Smart Connections', '4.7.2', 'Breadcrumbs', '4.23.0']) {
			expect(c).toContain(pin);
		}
		expect(c).toContain('michaelpporter/breadcrumbs');
		expect(c).toMatch(/optional/i);
		expect(c).toMatch(/capability-detected/i);
	});

	it('documents the read-only, local-only, isolated safety posture', () => {
		if (!existsSync(readme)) expect.fail('README.md does not exist');
		const c = readFileSync(readme, 'utf8');
		expect(c).toContain('read-only and local-only');
		expect(c).toContain('no network calls');
		expect(c).toContain('bounded read-only `.smart-env` ajson fallback');
		expect(c).toContain('externalized layout degrades to a typed result');
		expect(c).toContain('typed `up`/`down`/`next`/`prev` edges');
		expect(c).toContain('circuit breaker');
		expect(c).toContain('typed error');
		expect(c).toContain('core detection, analysis and repair are unchanged');
		expect(c).toContain('No additional dependencies are required');
	});
});
