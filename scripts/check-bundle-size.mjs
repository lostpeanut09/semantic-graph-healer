// Bundle-size gate for the production main.js bundle.
// INF-14 / D-10: soft budget per the dated multi-source check of 2026-12-16.
// This is a heavy plugin (Svelte dashboard + inline analysis worker + AI layer,
// with a three.js 3D view planned for a later phase): Obsidian sets NO numeric
// limit on main.js, and the installer delivers only
// main.js/manifest.json/styles.css, so sibling entries cannot shrink the
// delivered bundle. The one real cliff is Obsidian Sync Standard's per-file
// 5 MB cap (applies to plugin sync opt-ins; exact byte value unpublished).
// Spec (Excalidraw/GD4AI precedent): WARN above 1.5 MiB (non-blocking; record
// the delta and check lazy-import/minify levers), FAIL at or above 5,000,000 B
// (the conservative decimal reading of "5 MB"). On FAIL: recover bytes at the
// build (trim/dedup/lazy-load), do not raise the number.
// Usage: node scripts/check-bundle-size.mjs [bundle] [--report]
import { existsSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const BUNDLE_WARN_BYTES = 1572864; // 1.5 MiB soft budget (warn-only)
export const BUNDLE_FAIL_BYTES = 5000000; // Sync Standard decimal cliff (hard fail)
export const BUNDLE_BUDGET_BYTES = BUNDLE_FAIL_BYTES; // compat alias: the fail ceiling

export function checkBundleSize(bytes, budget) {
	if (budget !== undefined) {
		const ok = bytes <= budget;
		const level = ok ? 'ok' : 'fail';
		const message = ok
			? `bundle is ${bytes} bytes (budget ${budget})`
			: `bundle is ${bytes} bytes, over the ${budget}-byte budget by ${bytes - budget}`;
		return { ok, level, message };
	}
	if (bytes >= BUNDLE_FAIL_BYTES) {
		return {
			ok: false,
			level: 'fail',
			message: `bundle is ${bytes} bytes, at or over the ${BUNDLE_FAIL_BYTES}-byte fail ceiling (Obsidian Sync Standard per-file cap)` ,
		};
	}
	if (bytes > BUNDLE_WARN_BYTES) {
		return {
			ok: true,
			level: 'warn',
			message: `bundle is ${bytes} bytes (soft budget ${BUNDLE_WARN_BYTES}; fail ceiling ${BUNDLE_FAIL_BYTES})`,
		};
	}
	return {
		ok: true,
		level: 'ok',
		message: `bundle is ${bytes} bytes (soft budget ${BUNDLE_WARN_BYTES}; fail ceiling ${BUNDLE_FAIL_BYTES})`,
	};
}

export function topContributors(metafile, limit = 10) {
	const outputs = Object.values(metafile.outputs ?? {});
	if (outputs.length === 0) return [];
	const inputs = outputs[0].inputs ?? {};
	return Object.entries(inputs)
		.map(([file, meta]) => ({ file, bytes: meta.bytesInOutput ?? 0 }))
		.sort((a, b) => b.bytes - a.bytes)
		.slice(0, limit);
}

const isCli =
	typeof process.argv[1] === 'string' &&
	import.meta.url === pathToFileURL(process.argv[1]).href;

if (isCli) {
	const args = process.argv.slice(2);
	const report = args.includes('--report');
	const bundlePath = args.find((arg) => !arg.startsWith('--')) ?? 'main.js';

	if (!existsSync(bundlePath)) {
		console.error(`bundle not found: ${bundlePath}`);
		process.exit(1);
	}

	const { ok, level, message } = checkBundleSize(readFileSync(bundlePath).length);
	console.log(`${bundlePath}: ${message}`);
	if (level === 'warn') {
		console.log(
			`warning: over the ${BUNDLE_WARN_BYTES}-byte soft budget — record the delta and check lazy-import/minify levers (non-blocking)`,
		);
	}

	if (report) {
		if (!existsSync('bundle-metafile.json')) {
			console.error('bundle-metafile.json not found - run a production build first');
			process.exit(1);
		}
		const metafile = JSON.parse(readFileSync('bundle-metafile.json', 'utf8'));
		console.log('top contributors:');
		for (const { file, bytes } of topContributors(metafile)) {
			console.log(`  ${String(bytes).padStart(8)}  ${file}`);
		}
	}

	process.exit(ok ? 0 : 1);
}
