/**
 * The laziness contract, proven by observables instead of convention:
 * importing the eager chain evaluates the 3D payload zero times, the first
 * open evaluates it exactly once, and the module registry keeps it at one
 * afterwards. A source-shape assertion backs the counter: no eager module may
 * value-import three or statically import the lazy entry.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { App, WorkspaceLeaf } from 'obsidian';
import { describe, expect, it } from 'vitest';
import { loadGraphData } from '../../../src/ui/3d/graphData';
import { lazyEntryEvaluations } from '../../../src/ui/3d/lazyState';
import { VIEW3D_VIEW_TYPE, View3d } from '../../../src/ui/3d/view3d';
import type { View3dDeps } from '../../../src/ui/3d/view3dEntry';
import { FakeRendererPort, fakeCanvas } from './fakes';

const MockLeaf = WorkspaceLeaf as unknown as new (app: App) => WorkspaceLeaf;

/** One eager view over a one-note graph and a recording renderer. */
function createHarness() {
	const app = App.createConfigured__({ files: {} });
	const leaf = new MockLeaf(app);
	const deps: View3dDeps = {
		loadGraphData: () =>
			loadGraphData({
				files: () => ['a.md'],
				edgesForPath: () => ({ ok: true, value: [] }),
				chunk: { now: () => 0, yield: async () => undefined },
			}),
		getMetrics: () => null,
		createCanvas: () => fakeCanvas('webgl2'),
		createRenderer: (canvas) => new FakeRendererPort(canvas),
		requestFrame: () => 1,
		cancelFrame: () => undefined,
		chunk: { now: () => 0, yield: async () => undefined },
	};
	return { view: new View3d(leaf, deps) };
}

/** The text of one eager 3D module. */
function sourceOf(file: string): string {
	return readFileSync(join(process.cwd(), 'src/ui/3d', file), 'utf8');
}

/**
 * Module specifiers of value imports. `import type ...;` statements are
 * erased at build and therefore allowed; everything else is a real edge.
 */
function valueImportSpecifiers(source: string): string[] {
	const withoutTypeImports = source.replace(/import\s+type\s+[^;]+;/g, '');
	return [...withoutTypeImports.matchAll(/\bfrom\s+['"]([^'"]+)['"]/g)].map((match) => match[1]!);
}

describe('lazy entry contract', () => {
	it('importing the eager chain evaluates nothing and defines the view type', () => {
		expect(lazyEntryEvaluations()).toBe(0);
		expect(VIEW3D_VIEW_TYPE).toBe('sgh-3d-view');
	});

	it('evaluates the lazy entry exactly once on first open and never again', async () => {
		const harness = createHarness();

		await harness.view.onOpen();
		expect(lazyEntryEvaluations()).toBe(1);

		await harness.view.onClose();
		await harness.view.onOpen();
		// The module registry caches the evaluated module: a reopen adds nothing.
		expect(lazyEntryEvaluations()).toBe(1);
	});
});

describe('eager module shape', () => {
	const EAGER_MODULES = ['view3d.ts', 'lazyState.ts', 'constants.ts', 'graphData.ts'];

	it('never value-imports three from an eager module', () => {
		for (const file of EAGER_MODULES) {
			expect(valueImportSpecifiers(sourceOf(file)), file).not.toContain('three');
		}
	});

	it('reaches the lazy entry only through the dynamic import', () => {
		for (const file of EAGER_MODULES) {
			expect(valueImportSpecifiers(sourceOf(file)), file).not.toContain('./view3dEntry');
		}
		expect(sourceOf('view3d.ts')).toContain("import('./view3dEntry')");
	});
});
