// D-04: deploy the build into the dedicated test vault.
// Worktree-safe: the repository root comes from this script's location, never process.cwd().
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));

/** Repository root: the directory above scripts/. Never derived from the current directory. */
export const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');

/** The artifacts Obsidian needs at the plugin root. */
const ARTIFACTS = ['main.js', 'manifest.json', 'styles.css'];

/**
 * Obsidian's default configuration folder name. `Vault#configDir` is authoritative at runtime
 * (the user can override it), so this is only the default the deploy layout assumes.
 */
export const DEFAULT_CONFIG_DIR = '.obsidian';

export class DeployError extends Error {
	constructor(message) {
		super(message);
		this.name = 'DeployError';
	}
}

/**
 * T-02-13: a manifest id becomes one directory name. Reject anything that is not
 * a single path segment before node:path joins it under .obsidian/plugins/.
 */
function assertPluginId(pluginId) {
	if (typeof pluginId !== 'string' || pluginId.length === 0) {
		throw new DeployError(`Invalid plugin id ${JSON.stringify(pluginId)}: expected a non-empty string`);
	}
	if (
		pluginId === '.' ||
		pluginId === '..' ||
		pluginId.includes('/') ||
		pluginId.includes('\\') ||
		path.isAbsolute(pluginId)
	) {
		throw new DeployError(`Invalid plugin id "${pluginId}": a manifest id must be a single path segment`);
	}
}

/**
 * Resolve the plugin folder Obsidian loads from.
 * TEST_VAULT_PLUGIN_DIR wins verbatim; otherwise <root>/test-vault/.obsidian/plugins/<manifest id>.
 */
export function resolvePluginTargetDir({ root = REPO_ROOT, pluginId, env = process.env } = {}) {
	assertPluginId(pluginId);
	if (env.TEST_VAULT_PLUGIN_DIR) return env.TEST_VAULT_PLUGIN_DIR;
	return path.join(root, 'test-vault', DEFAULT_CONFIG_DIR, 'plugins', pluginId);
}

function readManifest(root) {
	const manifestPath = path.join(root, 'manifest.json');
	try {
		return JSON.parse(readFileSync(manifestPath, 'utf8'));
	} catch (error) {
		throw new DeployError(`Cannot read ${manifestPath}: ${error.message}`);
	}
}

/**
 * Copy main.js, manifest.json and styles.css into the test vault plugin folder.
 * Returns { status: 'copied' | 'skipped', target, files }.
 * A missing test vault is a skip (CI has no test-vault); a missing main.js is a DeployError.
 */
export function installToTestVault({ root = REPO_ROOT, quiet = false } = {}) {
	const manifest = readManifest(root);
	const target = resolvePluginTargetDir({ root, pluginId: manifest.id });
	const overridden = Boolean(process.env.TEST_VAULT_PLUGIN_DIR);
	const vaultDir = path.join(root, 'test-vault');
	if (!overridden && !existsSync(vaultDir)) {
		if (!quiet) console.log(`[deploy] no test vault at ${vaultDir} - skipping`);
		return { status: 'skipped', target, files: [] };
	}

	const mainPath = path.join(root, 'main.js');
	if (!existsSync(mainPath)) {
		throw new DeployError(`main.js not found at ${mainPath} - run a build first`);
	}

	mkdirSync(target, { recursive: true });
	const files = ARTIFACTS.filter((name) => existsSync(path.join(root, name)));
	for (const name of files) {
		copyFileSync(path.join(root, name), path.join(target, name));
	}

	// D-05: pjeby/hot-reload reloads after 750 ms of silence whenever .hotreload changes.
	if (existsSync(path.join(path.dirname(target), 'hot-reload'))) {
		writeFileSync(path.join(target, '.hotreload'), '');
	}

	if (!quiet) console.log(`[deploy] copied ${files.join(', ')} to ${target}`);
	return { status: 'copied', target, files };
}

// CLI entry: only when executed directly, never on import.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	try {
		installToTestVault();
	} catch (error) {
		console.error(error.message);
		process.exit(1);
	}
}
