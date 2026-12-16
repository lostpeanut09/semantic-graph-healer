import { spawnSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
// @ts-expect-error -- untyped ESM build script, intentionally outside the TS project
import * as rawSizeGate from '../../scripts/check-bundle-size.mjs';
import { DASHBOARD_VIEW_TYPE } from '../../src/ui/dashboardView';

/**
 * Production-bundle smoke gate: the build itself runs here (CI tests before it
 * builds), so a refit that drops the Svelte plugin from production - compiling
 * components in tests only - fails immediately instead of shipping a dashboard
 * mount path that was never compiled into main.js.
 */

type SizeGate = {
	BUNDLE_BUDGET_BYTES: number;
	checkBundleSize: (bytes: number, budget?: number) => { ok: boolean; message: string };
};

const sizeGate = rawSizeGate as unknown as SizeGate;

// process.cwd() is the repo root under vitest (the tsconfig.split precedent);
// import.meta.url is an http URL in the jsdom environment, so it cannot locate disk.
const repoRoot = process.cwd();
const metafilePath = join(repoRoot, 'bundle-metafile.json');
const bundlePath = join(repoRoot, 'main.js');

beforeAll(() => {
	const result = spawnSync(process.execPath, ['esbuild.config.mjs', 'production'], {
		cwd: repoRoot,
		encoding: 'utf8',
		timeout: 300_000,
	});
	expect(result.status, result.stderr || result.stdout).toBe(0);
}, 300_000);

function metafileInputs(): string[] {
	const metafile = JSON.parse(readFileSync(metafilePath, 'utf8')) as {
		outputs: Record<string, { inputs: Record<string, unknown> }>;
	};
	const output = metafile.outputs['main.js'];
	expect(output, 'production metafile has a main.js output').toBeDefined();
	return Object.keys(output?.inputs ?? {}).map((path) => path.replace(/\\/g, '/'));
}

describe('bundle smoke', () => {
	it('production metafile includes the dashboard view and a .svelte component', () => {
		const inputs = metafileInputs();
		expect(inputs.some((path) => path.endsWith('src/ui/dashboardView.ts'))).toBe(true);
		expect(inputs.some((path) => /src\/ui\/[^/]+\.svelte$/.test(path))).toBe(true);
	});

	it('production metafile includes every dashboard-phase component input', () => {
		const inputs = metafileInputs();
		for (const name of ['Dashboard', 'ReasoningShell', 'AnalysisTable', 'GraphPopup', 'Onboarding']) {
			expect(inputs.some((path) => path.endsWith(`src/ui/${name}.svelte`)), name).toBe(true);
		}
	});

	it('built main.js contains the dashboard view-type string', () => {
		const bundle = readFileSync(bundlePath, 'utf8');
		expect(bundle).toContain(DASHBOARD_VIEW_TYPE);
	});

	it('built main.js stays within the soft-budget fail ceiling', () => {
		const bytes = statSync(bundlePath).size;
		expect(sizeGate.checkBundleSize(bytes).ok, sizeGate.checkBundleSize(bytes).message).toBe(
			true,
		);
		expect(sizeGate.BUNDLE_BUDGET_BYTES).toBe(5000000);
	});
});
