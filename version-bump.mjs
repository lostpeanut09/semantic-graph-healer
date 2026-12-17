// npm-version companion: package.json's "version" script bumps package.json,
// then this script mirrors the new version into manifest.json and versions.json.
// Obsidian installs read manifest.json, so the identity files must move together.
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));

/** Repository root: the directory holding this script. Never derived from the cwd. */
export const REPO_ROOT = SCRIPT_DIR;

const STRICT_SEMVER = /^\d+\.\d+\.\d+$/;

export class VersionBumpError extends Error {
	constructor(message, file) {
		super(file === undefined ? message : `${file}: ${message}`);
		this.name = 'VersionBumpError';
		if (file !== undefined) this.file = file;
	}
}

function readJson(root, file) {
	const target = path.join(root, file);
	if (!existsSync(target)) throw new VersionBumpError('file is missing', file);
	let parsed;
	try {
		parsed = JSON.parse(readFileSync(target, 'utf8'));
	} catch (error) {
		throw new VersionBumpError(`unparsable JSON (${error.message})`, file);
	}
	if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
		throw new VersionBumpError('expected a JSON object', file);
	}
	return parsed;
}

function stageJson(root, file, value) {
	const target = path.join(root, file);
	const temp = `${target}.${process.pid}.tmp`;
	writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`);
	return temp;
}

/**
 * Mirror targetVersion into manifest.json and versions.json.
 * package.json is deliberately untouched: `npm version` already bumped it.
 *
 * Both files are staged as temp files and swapped in with rename, versions.json
 * first: a failure before the manifest swap leaves the source-of-truth manifest
 * untouched, and a failure at the manifest swap restores versions.json to its
 * exact prior bytes. A half-written contract is never left behind silently.
 *
 * Returns { changed, version }; an already-current target writes nothing.
 */
export function bumpVersion({ root = REPO_ROOT, targetVersion } = {}) {
	if (typeof targetVersion !== 'string' || !STRICT_SEMVER.test(targetVersion)) {
		throw new VersionBumpError(
			`target version ${JSON.stringify(targetVersion)} is not strict semver x.y.z`,
		);
	}
	const manifest = readJson(root, 'manifest.json');
	const versions = readJson(root, 'versions.json');
	if (typeof manifest.minAppVersion !== 'string' || !STRICT_SEMVER.test(manifest.minAppVersion)) {
		throw new VersionBumpError('missing a strict x.y.z "minAppVersion" string', 'manifest.json');
	}
	if (manifest.version === targetVersion) {
		if (versions[targetVersion] === manifest.minAppVersion) {
			return { changed: false, version: targetVersion };
		}
		// Repair a missing or stale mapping left by a partial write or a manual edit.
		versions[targetVersion] = manifest.minAppVersion;
		const temp = stageJson(root, 'versions.json', versions);
		try {
			renameSync(temp, path.join(root, 'versions.json'));
		} catch (error) {
			rmSync(temp, { force: true });
			throw new VersionBumpError(
				`could not repair versions.json (${error.message}); run: git checkout -- versions.json`,
				'versions.json',
			);
		}
		return { changed: true, version: targetVersion };
	}

	const versionsRaw = readFileSync(path.join(root, 'versions.json'), 'utf8');
	manifest.version = targetVersion;
	versions[targetVersion] = manifest.minAppVersion;
	let versionsTemp;
	let manifestTemp;
	try {
		versionsTemp = stageJson(root, 'versions.json', versions);
		manifestTemp = stageJson(root, 'manifest.json', manifest);
		renameSync(versionsTemp, path.join(root, 'versions.json'));
		renameSync(manifestTemp, path.join(root, 'manifest.json'));
	} catch (error) {
		// versions.json may already be swapped; restore its exact prior bytes.
		try {
			const restoreTemp = `${path.join(root, 'versions.json')}.${process.pid}.restore.tmp`;
			writeFileSync(restoreTemp, versionsRaw);
			renameSync(restoreTemp, path.join(root, 'versions.json'));
		} catch {
			// Restoration failed too; the guidance below is the fallback.
		}
		for (const temp of [versionsTemp, manifestTemp]) {
			if (temp !== undefined) rmSync(temp, { force: true });
		}
		throw new VersionBumpError(
			`could not write the version files atomically (${error.message}); if they are inconsistent, run: git checkout -- package.json manifest.json versions.json`,
			'manifest.json',
		);
	}
	return { changed: true, version: targetVersion };
}

// CLI entry: only when executed directly, never on import.
const isCli =
	typeof process.argv[1] === 'string' &&
	import.meta.url === pathToFileURL(process.argv[1]).href;

if (isCli) {
	try {
		const targetVersion = process.env.npm_package_version;
		if (targetVersion === undefined || targetVersion === '') {
			throw new VersionBumpError('npm_package_version is not set; run this through `npm version`');
		}
		// VERSION_BUMP_ROOT is a test seam: the CLI guard is exercised against a
		// fixture tree instead of the real repository. Production never sets it.
		const root = process.env.VERSION_BUMP_ROOT || REPO_ROOT;
		const { changed, version } = bumpVersion({ root, targetVersion });
		console.log(
			changed
				? `version-bump: manifest.json and versions.json -> ${version}`
				: `version-bump: already at ${version}`,
		);
	} catch (error) {
		console.error(
			error instanceof VersionBumpError ? `${error.name}: ${error.message}` : error.message,
		);
		process.exit(1);
	}
}
