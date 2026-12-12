// A worker entry imported with the `?worker-source` suffix resolves to the
// bundled worker text through scripts/inlineWorkerPlugin.mjs.
declare module '*?worker-source' {
	const source: string;
	export default source;
}
