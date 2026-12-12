/**
 * The inlined analysis worker source. The `?worker-source` suffix is resolved
 * by scripts/inlineWorkerPlugin.mjs at build time (nested esbuild build) and
 * stubbed to a literal in tests by vitest.config.ts.
 */
import source from './analysis.worker?worker-source';

/** The bundled analysis worker text, inlined into the plugin bundle at build time. */
export const ANALYSIS_WORKER_SOURCE: string = source;
