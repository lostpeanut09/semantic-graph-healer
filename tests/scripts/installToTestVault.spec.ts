import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
// @ts-expect-error -- untyped ESM build script, intentionally outside the TS project
import * as rawDeploy from '../../scripts/install-to-test-vault.mjs';

type InstallResult = { status: 'copied' | 'skipped'; target: string; files: string[] };

type Deploy = {
	REPO_ROOT: string;
	DEFAULT_CONFIG_DIR: string;
	resolvePluginTargetDir: (options?: {
		root?: string;
		pluginId?: string;
		env?: Record<string, string | undefined>;
	}) => string;
	installToTestVault: (options?: { root?: string; quiet?: boolean }) => InstallResult;
};

const { REPO_ROOT, DEFAULT_CONFIG_DIR, resolvePluginTargetDir, installToTestVault } = rawDeploy as unknown as Deploy;

const REPO_ROOT_FROM_TEST = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

const temps: string[] = [];

function tempDir(prefix = 'sgh-deploy-'): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	temps.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
	delete process.env.TEST_VAULT_PLUGIN_DIR;
});

type FixtureOptions = { main?: boolean; styles?: boolean; id?: string };

function pluginFixture({ main = true, styles = true, id = 'semantic-graph-healer' }: FixtureOptions = {}) {
	const root = tempDir();
	const vault = join(root, 'test-vault');
	mkdirSync(join(vault, DEFAULT_CONFIG_DIR, 'plugins'), { recursive: true });
	writeFileSync(
		join(root, 'manifest.json'),
		JSON.stringify({ id, name: 'Semantic Graph Healer', version: '1.0.0' }),
	);
	if (main) writeFileSync(join(root, 'main.js'), '/* bundle */');
	if (styles) writeFileSync(join(root, 'styles.css'), '/* styles */');
	return { root, vault, target: join(vault, DEFAULT_CONFIG_DIR, 'plugins', id) };
}

describe('resolvePluginTargetDir', () => {
	it('joins the plugin id under the test vault plugins folder by default', () => {
		expect(resolvePluginTargetDir({ root: 'C:\\dev\\repo', pluginId: 'semantic-graph-healer', env: {} })).toBe(
			join('C:\\dev\\repo', 'test-vault', DEFAULT_CONFIG_DIR, 'plugins', 'semantic-graph-healer'),
		);
	});

	it('normalizes a Windows-style root through node:path instead of string concatenation', () => {
		const target = resolvePluginTargetDir({
			root: 'C:\\Users\\dev\\repo/',
			pluginId: 'semantic-graph-healer',
			env: {},
		});
		expect(target.endsWith(join('test-vault', DEFAULT_CONFIG_DIR, 'plugins', 'semantic-graph-healer'))).toBe(true);
		expect(target).not.toContain('//');
	});

	it('lets TEST_VAULT_PLUGIN_DIR win verbatim', () => {
		const override = join('somewhere', 'else', 'plugins', 'custom');
		expect(
			resolvePluginTargetDir({
				root: join('ignored', 'root'),
				pluginId: 'semantic-graph-healer',
				env: { TEST_VAULT_PLUGIN_DIR: override },
			}),
		).toBe(override);
	});

	it('resolves a normal id', () => {
		expect(
			resolvePluginTargetDir({ root: tempDir(), pluginId: 'semantic-graph-healer', env: {} }),
		).toContain('semantic-graph-healer');
	});

	it.each(['../evil', 'a/b', 'a\\b', '.', '..'])('rejects the non-segment id %j with a named error', (pluginId) => {
		let caught: unknown;
		try {
			resolvePluginTargetDir({ root: tempDir(), pluginId, env: {} });
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(Error);
		expect((caught as Error).name).toBe('DeployError');
		expect((caught as Error).message).toContain(pluginId);
	});
});

describe('installToTestVault', () => {
	it('skips when the test vault directory is absent (CI)', () => {
		const root = tempDir();
		writeFileSync(join(root, 'manifest.json'), JSON.stringify({ id: 'semantic-graph-healer' }));
		writeFileSync(join(root, 'main.js'), '/* bundle */');
		expect(installToTestVault({ root, quiet: true })).toEqual({
			status: 'skipped',
			target: join(root, 'test-vault', DEFAULT_CONFIG_DIR, 'plugins', 'semantic-graph-healer'),
			files: [],
		});
	});

	it('copies main.js, manifest.json and styles.css into the vault plugin folder', () => {
		const { root, target } = pluginFixture();
		const result = installToTestVault({ root, quiet: true });
		expect(result.status).toBe('copied');
		expect([...result.files].sort()).toEqual(['main.js', 'manifest.json', 'styles.css']);
		for (const name of result.files) {
			expect(existsSync(join(target, name))).toBe(true);
		}
		expect(readFileSync(join(target, 'main.js'), 'utf8')).toBe('/* bundle */');
	});

	it('throws a named error when main.js is missing', () => {
		const { root } = pluginFixture({ main: false });
		let caught: unknown;
		try {
			installToTestVault({ root, quiet: true });
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(Error);
		expect((caught as Error).name).toBe('DeployError');
		expect((caught as Error).message).toMatch(/main\.js/);
	});

	it('does not create .hotreload when the sibling hot-reload plugin is absent', () => {
		const { root, target } = pluginFixture();
		installToTestVault({ root, quiet: true });
		expect(existsSync(join(target, '.hotreload'))).toBe(false);
	});

	it('creates .hotreload when the sibling hot-reload plugin exists', () => {
		const { root, target } = pluginFixture();
		mkdirSync(join(dirname(target), 'hot-reload'));
		installToTestVault({ root, quiet: true });
		expect(existsSync(join(target, '.hotreload'))).toBe(true);
	});

	it('redirects the copy to TEST_VAULT_PLUGIN_DIR', () => {
		const { root } = pluginFixture();
		const override = tempDir();
		process.env.TEST_VAULT_PLUGIN_DIR = override;
		const result = installToTestVault({ root, quiet: true });
		expect(result.target).toBe(override);
		expect(existsSync(join(override, 'main.js'))).toBe(true);
	});
});

describe('worktree safety', () => {
	it('resolves the repository root from the script location, not the current directory', () => {
		expect(REPO_ROOT).toBe(REPO_ROOT_FROM_TEST);
		const cwd = tempDir();
		const script = join(REPO_ROOT_FROM_TEST, 'scripts', 'install-to-test-vault.mjs');
		const code = [
			`import { resolvePluginTargetDir } from ${JSON.stringify(pathToFileURL(script).href)};`,
			`process.stdout.write(resolvePluginTargetDir({ pluginId: 'semantic-graph-healer', env: {} }));`,
		].join('\n');
		const result = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
			cwd,
			encoding: 'utf8',
		});
		expect(result.status).toBe(0);
		const printed = result.stdout.trim();
		expect(printed).toBe(
			join(REPO_ROOT_FROM_TEST, 'test-vault', DEFAULT_CONFIG_DIR, 'plugins', 'semantic-graph-healer'),
		);
		expect(printed.startsWith(cwd)).toBe(false);
	});
});
