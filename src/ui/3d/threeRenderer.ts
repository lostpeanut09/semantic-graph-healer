/**
 * The thin three adapter behind RendererPort: context creation plus pure
 * delegation, no logic of its own. It is the production default only - every
 * test injects a recording fake, because jsdom has no WebGL context.
 */
import { WebGLRenderer } from 'three';
import type { RendererPort } from './rendererPort';

/**
 * Creates the WebGL renderer over an existing canvas. Throws when no context
 * can be created (three's constructor does) - the caller turns that into the
 * typed fallback.
 */
export function createThreeRenderer(canvas: HTMLCanvasElement): RendererPort {
	const renderer = new WebGLRenderer({ canvas, antialias: true });
	return {
		domElement: renderer.domElement,
		setSize: (width, height) => renderer.setSize(width, height, false),
		setPixelRatio: (ratio) => renderer.setPixelRatio(ratio),
		render: (scene, camera) => renderer.render(scene, camera),
		dispose: () => renderer.dispose(),
		forceContextLoss: () => renderer.forceContextLoss(),
	};
}
