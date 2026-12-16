/**
 * Recording doubles for the 3D renderer seam: a RendererPort that counts every
 * call, a disposal registry that makes a leak a failing assertion, and a canvas
 * whose WebGL context answers per mode. No GPU is ever touched.
 */
import type { Camera, Scene } from 'three';
import type { RendererPort } from '../../../src/ui/3d/rendererPort';

/** A RendererPort that records calls instead of rendering anything. */
export class FakeRendererPort implements RendererPort {
	readonly renders: Array<{ scene: Scene; camera: Camera }> = [];
	readonly sizes: Array<{ width: number; height: number }> = [];
	readonly pixelRatios: number[] = [];
	disposes = 0;
	contextLosses = 0;

	constructor(readonly domElement: HTMLCanvasElement = fakeCanvas('webgl2')) {}

	setSize(width: number, height: number): void {
		this.sizes.push({ width, height });
	}

	setPixelRatio(ratio: number): void {
		this.pixelRatios.push(ratio);
	}

	render(scene: Scene, camera: Camera): void {
		this.renders.push({ scene, camera });
	}

	dispose(): void {
		this.disposes += 1;
	}

	forceContextLoss(): void {
		this.contextLosses += 1;
	}
}

/** Counts disposals per kind, so a resource leaked across open/close cycles is observable. */
export class DisposableRegistry {
	readonly #disposed: Array<{ kind: string; resource: { dispose(): void } }> = [];

	/** Disposes the resource and records it once under `kind` (e.g. 'geometry', 'material'). */
	dispose<T extends { dispose(): void }>(kind: string, resource: T): T {
		this.#disposed.push({ kind, resource });
		resource.dispose();
		return resource;
	}

	/** How many resources of `kind` were disposed. */
	count(kind: string): number {
		return this.#disposed.filter((entry) => entry.kind === kind).length;
	}

	/** Every disposal recorded so far. */
	get total(): number {
		return this.#disposed.length;
	}
}

/**
 * A real canvas element whose `getContext` answers per mode: 'webgl2' serves
 * only webgl2, 'webgl' only webgl, null serves neither (the jsdom reality).
 * A real element (not a cast object) so it can be mounted into a container -
 * the view appends the renderer's canvas - while jsdom's unimplemented
 * getContext is never reached.
 */
export function fakeCanvas(mode: 'webgl2' | 'webgl' | null): HTMLCanvasElement {
	const canvas = document.createElement('canvas');
	const context: Record<string, unknown> = {};
	canvas.getContext = ((kind: string): unknown => {
		if (mode === 'webgl2' && kind === 'webgl2') return context;
		if (mode === 'webgl' && kind === 'webgl') return context;
		return null;
	}) as HTMLCanvasElement['getContext'];
	return canvas;
}
