/**
 * The renderer seam: everything the 3D view needs from a WebGL renderer,
 * narrowed to one interface so mount/dispose tests need no GPU. The three
 * adapter is constructed inside the lazy module; tests inject a recording fake.
 *
 * The three import is type-only - erased at build - so eager modules that
 * import this port stay free of three.
 */
import type { Camera, Scene } from 'three';

/** The narrow WebGL surface the view drives; `domElement` is where it renders. */
export interface RendererPort {
	readonly domElement: HTMLCanvasElement;
	setSize(width: number, height: number): void;
	setPixelRatio(ratio: number): void;
	render(scene: Scene, camera: Camera): void;
	dispose(): void;
	forceContextLoss(): void;
}

/**
 * Creates the renderer over an existing canvas. Allowed to throw: three's
 * constructor does when the canvas has no WebGL context, and the caller turns
 * that into the typed fallback.
 */
export type RendererFactory = (canvas: HTMLCanvasElement) => RendererPort;
