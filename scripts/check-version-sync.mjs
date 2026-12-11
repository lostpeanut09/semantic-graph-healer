// Version-sync gate for releases (D-07 / QUA-03).
// package.json, manifest.json and versions.json must agree, and a release tag
// must match manifest.json - Obsidian installs read manifest.json, not
// package.json, so a tag that disagrees would publish mislabeled assets.
// Usage: node scripts/check-version-sync.mjs [--tag v1.2.3]
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export class VersionFileError extends Error {
	constructor(file, reason) {
		super(`${file}: ${reason}`);
		this.name = 'VersionFileError';
		this.file = file;
	}
}

function readJson(root, file) {
	const path = join(root, file);
	if (!existsSync(path)) throw new VersionFileError(file, 'file is missing');
	let parsed;
	try {
		parsed = JSON.parse(readFileSync(path, 'utf8'));
	} catch (error) {
		throw new VersionFileError(file, `unparsable JSON (${error.message})`);
	}
	if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
		throw new VersionFileError(file, 'expected a JSON object');
	}
	return parsed;
}

function readVersion(root, file) {
	const { version } = readJson(root, file);
	if (typeof version !== 'string' || version.length === 0) {
		throw new VersionFileError(file, 'missing a non-empty "version" string');
	}
	return version;
}

export function readVersions({ root = process.cwd() } = {}) {
	const packageVersion = readVersion(root, 'package.json');
	const manifestVersion = readVersion(root, 'manifest.json');
	const versions = readJson(root, 'versions.json');
	return { packageVersion, manifestVersion, versions };
}

export function checkVersionSync({ root = process.cwd(), tag = '' } = {}) {
	let packageVersion;
	let manifestVersion;
	let versions;
	try {
		({ packageVersion, manifestVersion, versions } = readVersions({ root }));
	} catch (error) {
		if (error instanceof VersionFileError) return { ok: false, problems: [error.message] };
		throw error;
	}

	const problems = [];
	if (manifestVersion !== packageVersion) {
		problems.push(
			`manifest.json version ${manifestVersion} does not match package.json version ${packageVersion}`,
		);
	}
	if (!Object.prototype.hasOwnProperty.call(versions, manifestVersion)) {
		problems.push(`versions.json has no entry for manifest.json version ${manifestVersion}`);
	}
	const tagVersion = tag.replace(/^v/, '');
	if (tagVersion.length > 0 && tagVersion !== manifestVersion) {
		problems.push(`release tag ${tag} does not match manifest.json version ${manifestVersion}`);
	}
	return { ok: problems.length === 0, problems };
}

const isCli =
	typeof process.argv[1] === 'string' &&
	import.meta.url === pathToFileURL(process.argv[1]).href;

if (isCli) {
	const args = process.argv.slice(2);
	const tagIndex = args.indexOf('--tag');
	const tag = tagIndex === -1 ? '' : (args[tagIndex + 1] ?? '');
	const { ok, problems } = checkVersionSync({ tag });
	if (!ok) {
		for (const problem of problems) console.error(problem);
		process.exit(1);
	}
	console.log('version sync: ok');
}
