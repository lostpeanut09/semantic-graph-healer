import { describe, expect, it } from 'vitest';
import { TextDecoder as NodeTextDecoder, TextEncoder as NodeTextEncoder } from 'node:util';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// jsdom exposes its own realm's intrinsics, so Node's TextEncoder output fails
// `instanceof Uint8Array` against jsdom's constructor - the invariant esbuild
// asserts at import time. Align both globals with Node's realm first.
const nodeUint8ArrayProto: unknown = Object.getPrototypeOf(Object.getPrototypeOf(Buffer.from('')));
const NodeUint8Array = (nodeUint8ArrayProto as { constructor: Uint8ArrayConstructor }).constructor;
globalThis.TextEncoder = NodeTextEncoder;
globalThis.TextDecoder = NodeTextDecoder;
globalThis.Uint8Array = NodeUint8Array;
const { build } = await import('esbuild');
const { inlineWorkerPlugin } = await import('../../scripts/inlineWorkerPlugin.mjs');

/**
 * Proves the `?worker-source` pipeline end-to-end: the local esbuild plugin must
 * turn a worker entry into a JS string holding the bundled IIFE, with the
 * obsidian-import guard actually firing.
 */
async function buildInlineWorker(entry: string, resolveDir: string): Promise<string> {
	const result = await build({
		stdin: { contents: entry, resolveDir, loader: 'ts' },
		bundle: true,
		write: false,
		format: 'esm',
		platform: 'browser',
		plugins: [inlineWorkerPlugin()],
		logLevel: 'silent',
	});
	const output = result.outputFiles?.[0];
	if (!output) throw new Error('the inline-worker build produced no output');
	return output.text;
}

describe('inlineWorkerPlugin', () => {
	it('inlines the bundled worker IIFE as a JS string', async () => {
		const output = await buildInlineWorker(
			"import source from './src/workers/analysis.worker.ts?worker-source';\nexport default source;",
			process.cwd(),
		);
		expect(output).toContain('sgh-analysis-worker');
		expect(output).toContain('onmessage');
		// A4: the worker stays dependency-free - no zod module may be bundled into it.
		expect(output).not.toContain('node_modules/zod');
	});

	it('rejects a worker that imports obsidian', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'sgh-worker-'));
		writeFileSync(
			join(dir, 'worker.ts'),
			"import { Notice } from 'obsidian';\nexport const notice = Notice;\n",
			'utf8',
		);
		try {
			await expect(
				buildInlineWorker(
					"import source from './worker.ts?worker-source';\nexport default source;",
					dir,
				),
			).rejects.toThrow(/must not import obsidian/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
