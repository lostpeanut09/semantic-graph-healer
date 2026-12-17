// Version-sync gate for releases (D-07 / QUA-03).
// manifest.json is the single source of version identity: package.json and
// versions.json must agree with it, the release tag must equal it exactly (no
// "v" prefix), and README.md must state the same minAppVersion floor. Obsidian
// installs read manifest.json, not package.json, so any drift would publish
// mislabeled assets or a fallback claim the app cannot honor.
// Usage: node scripts/check-version-sync.mjs [--tag 1.2.3]
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const STRICT_SEMVER = /^\d+\.\d+\.\d+$/;
// The one README claim line in the Requirements block: `minAppVersion`: **1.2.3**
const README_CLAIM = /`minAppVersion`:\s*\*\*(\d+\.\d+\.\d+)\*\*/g;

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

// Returns { claims } for every README floor statement, else { problem } naming the file.
function readReadmeClaims(root) {
	const path = join(root, 'README.md');
	if (!existsSync(path)) return { problem: 'README.md: file is missing' };
	const claims = [...readFileSync(path, 'utf8').matchAll(README_CLAIM)].map((match) => match[1]);
	if (claims.length === 0) return { problem: 'README.md: no `minAppVersion` claim found' };
	return { claims };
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
	let minAppVersion;
	try {
		({ packageVersion, manifestVersion, versions } = readVersions({ root }));
		({ minAppVersion } = readJson(root, 'manifest.json'));
	} catch (error) {
		if (error instanceof VersionFileError) return { ok: false, problems: [error.message] };
		throw error;
	}

	const problems = [];
	if (!STRICT_SEMVER.test(manifestVersion)) {
		problems.push(`manifest.json version ${manifestVersion} is not strict semver x.y.z`);
	}
	if (typeof minAppVersion !== 'string' || !STRICT_SEMVER.test(minAppVersion)) {
		problems.push(`manifest.json minAppVersion ${minAppVersion} is not strict semver x.y.z`);
	}
	if (manifestVersion !== packageVersion) {
		problems.push(
			`manifest.json version ${manifestVersion} does not match package.json version ${packageVersion}`,
		);
	}
	if (!Object.prototype.hasOwnProperty.call(versions, manifestVersion)) {
		problems.push(`versions.json has no entry for manifest.json version ${manifestVersion}`);
	} else if (versions[manifestVersion] !== minAppVersion) {
		problems.push(
			`versions.json maps ${manifestVersion} to ${versions[manifestVersion]} but manifest.json minAppVersion is ${minAppVersion}`,
		);
	}
	if (tag.startsWith('v')) {
		problems.push(`release tag ${tag} must not carry a "v" prefix; use ${manifestVersion}`);
	} else if (tag.length > 0 && tag !== manifestVersion) {
		problems.push(`release tag ${tag} does not match manifest.json version ${manifestVersion}`);
	}
	const readme = readReadmeClaims(root);
	if (readme.problem !== undefined) {
		problems.push(readme.problem);
	} else {
		for (const claim of readme.claims) {
			if (claim !== minAppVersion) {
				problems.push(
					`README.md claims minAppVersion ${claim} but manifest.json declares ${minAppVersion}`,
				);
			}
		}
	}
	return { ok: problems.length === 0, problems };
}

const isCli =
	typeof process.argv[1] === 'string' &&
	import.meta.url === pathToFileURL(process.argv[1]).href;

if (isCli) {
	const args = process.argv.slice(2);
	const usage = (message) => {
		console.error(`check-version-sync: ${message}`);
		console.error('usage: node scripts/check-version-sync.mjs [--tag <x.y.z>]');
		process.exit(1);
	};
	const tagArgs = args.filter((arg) => arg === '--tag' || arg.startsWith('--tag='));
	if (tagArgs.length > 1) usage('--tag was given more than once');
	let tag = '';
	if (tagArgs.length === 1) {
		const arg = tagArgs[0];
		const value = arg === '--tag' ? args[args.indexOf('--tag') + 1] : arg.slice('--tag='.length);
		if (value === undefined || value === '' || value.startsWith('--')) {
			usage('--tag requires a version value');
		}
		tag = value;
	}
	const { ok, problems } = checkVersionSync({ tag });
	if (!ok) {
		for (const problem of problems) console.error(problem);
		process.exit(1);
	}
	console.log('version sync: ok');
}
