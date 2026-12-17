import { spawnSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
// @ts-expect-error -- untyped ESM build script, intentionally outside the TS project
import * as rawSizeGate from '../../scripts/check-bundle-size.mjs';
import { VIEW3D_VIEW_TYPE } from '../../src/ui/3d/view3d';
import { DASHBOARD_VIEW_TYPE } from '../../src/ui/dashboardView';

/**
 * Production-bundle smoke gate: the build itself runs here (CI tests before it
 * builds), so a refit that drops the Svelte plugin from production - compiling
 * components in tests only - fails immediately instead of shipping a dashboard
 * mount path that was never compiled into main.js.
 */

type SizeGate = {
	BUNDLE_BUDGET_BYTES: number;
	checkBundleSize: (bytes: number, budget?: number) => {
		ok: boolean;
		level: string;
		message: string;
	};
};

const sizeGate = rawSizeGate as unknown as SizeGate;

/** Trim levers named when the soft budget warns - never a raised gate number. */
const TRIM_LEVERS = 'controls alias / hand-rolled orbit, Core-entry imports';

/** The eager 3D modules: everything the view needs before the lazy import resolves. */
const EAGER_3D_MODULES = [
	'src/ui/3d/view3d.ts',
	'src/ui/3d/lazyState.ts',
	'src/ui/3d/constants.ts',
	'src/ui/3d/graphData.ts',
	'src/ui/3d/palette.ts',
	'src/ui/3d/ghosts.ts',
	'src/ui/3d/lod.ts',
	'src/ui/3d/layout3d.ts',
	'src/ui/3d/geometry.ts',
	'src/ui/3d/rendererPort.ts',
	'src/ui/3d/webglProbe.ts',
	'src/ui/openViewLeaf.ts',
	'src/ui/3d/orbitControls.ts',
	'src/ui/3d/labels.ts',
] as const;

interface StaticImport {
	readonly typeOnly: boolean;
	readonly specifier: string;
}

/**
 * Static import statements in one source file: captures whether the statement
 * is `import type` and its specifier. Dynamic `import()` never matches (no
 * whitespace after `import`), and side-effect imports have no `from`.
 */
function staticImports(source: string): StaticImport[] {
	const imports: StaticImport[] = [];
	const pattern = /(?:^|\n)[ \t]*(import\s+(?:type\s+)?[^'";]*?\s+from\s+['"]([^'"]+)['"];?)/g;
	for (const match of source.matchAll(pattern)) {
		const statement = match[1] ?? '';
		imports.push({
			typeOnly: /^import\s+type\s/.test(statement),
			specifier: match[2] ?? '',
		});
	}
	return imports;
}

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

	it('production metafile includes the lazy 3D entry and the three module', () => {
		const inputs = metafileInputs();
		expect(inputs.some((path) => path.endsWith('src/ui/3d/view3dEntry.ts'))).toBe(true);
		expect(inputs.some((path) => path.endsWith('node_modules/three/build/three.module.js'))).toBe(
			true,
		);
	});

	it('eager 3D modules never value-import three or the lazy entry', () => {
		for (const relative of EAGER_3D_MODULES) {
			const source = readFileSync(join(repoRoot, relative), 'utf8');
			for (const entry of staticImports(source)) {
				if (entry.typeOnly) continue;
				expect(entry.specifier, `${relative}: value import of ${entry.specifier}`).not.toBe(
					'three',
				);
				expect(entry.specifier, `${relative}: static import of the lazy entry`).not.toContain(
					'view3dEntry',
				);
			}
		}
	});

	it('built main.js contains the dashboard view-type string', () => {
		const bundle = readFileSync(bundlePath, 'utf8');
		expect(bundle).toContain(DASHBOARD_VIEW_TYPE);
	});

	it('built main.js keeps the 3D view eager and the 3D payload behind a deferred factory', () => {
		const bundle = readFileSync(bundlePath, 'utf8');
		expect(bundle).toContain(VIEW3D_VIEW_TYPE);
		// esbuild's minified identifier alphabet includes $, so the class is [\w$].
		const deferredFactory = /Promise\.resolve\(\)\.then\(\(\)=>\([\w$]+\(\),[\w$]+\)\)/g;
		expect(bundle.match(deferredFactory)?.length ?? 0).toBeGreaterThan(0);
	});

	it('built main.js stays within the soft-budget fail ceiling', () => {
		const bytes = statSync(bundlePath).size;
		const result = sizeGate.checkBundleSize(bytes);
		const printed =
			result.level === 'warn'
				? `${result.level} - ${result.message}; trim levers: ${TRIM_LEVERS}`
				: `${result.level} - ${result.message}`;
		process.stdout.write(`bundle main.js: ${printed}\n`);
		const message =
			result.level === 'warn'
				? `${result.message}; trim levers: ${TRIM_LEVERS}`
				: result.message;
		expect(result.ok, message).toBe(true);
		expect(['ok', 'warn']).toContain(result.level);
		expect(sizeGate.BUNDLE_BUDGET_BYTES).toBe(5000000);
	});
});
