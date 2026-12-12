import path from 'node:path';
import esbuild from 'esbuild';

/** The one import a worker bundle can never carry: the Obsidian host API. */
const OBSIDIAN_IMPORT_ERROR = 'The analysis worker must not import obsidian';

/**
 * Rejects any worker bundle that imports the host-only `obsidian` package.
 * The worker global has no Obsidian app, so bundling it would ship host APIs
 * into a DOM-like sandbox and crash at runtime (threat T-04-06).
 */
export function forbidObsidianInWorker() {
	return {
		name: 'forbid-obsidian-in-worker',
		setup(build) {
			build.onResolve({ filter: /^obsidian$/ }, () => ({
				errors: [{ text: OBSIDIAN_IMPORT_ERROR }],
			}));
		},
	};
}

/**
 * Turns `import source from './x.worker?worker-source'` into the bundled worker
 * text: a nested esbuild build emits an IIFE string literal that the host turns
 * into an inline Blob worker (INF-01).
 */
export function inlineWorkerPlugin({ prod = false } = {}) {
	return {
		name: 'inline-worker-source',
		setup(build) {
			build.onResolve({ filter: /\?worker-source$/ }, (args) => ({
				path: path.resolve(args.resolveDir, args.path.replace(/\?worker-source$/, '')),
				namespace: 'worker-source',
			}));
			build.onLoad({ filter: /.*/, namespace: 'worker-source' }, async (args) => {
				// Never add inlineWorkerPlugin to the nested build: it would recurse.
				const result = await esbuild.build({
					entryPoints: [args.path],
					bundle: true,
					write: false,
					format: 'iife',
					platform: 'browser',
					target: 'es2021',
					minify: prod,
					sourcemap: false,
					metafile: true,
					logLevel: 'silent',
					plugins: [forbidObsidianInWorker()],
				});
				const [output] = result.outputFiles ?? [];
				if (!output) {
					throw new Error('the analysis worker build produced no output');
				}
				return {
					contents: `export default ${JSON.stringify(output.text)};`,
					loader: 'js',
					watchFiles: Object.keys(result.metafile.inputs).map((input) => path.resolve(input)),
				};
			});
		},
	};
}
