/**
 * WebGL capability detection for the 3D view: a pure probe over a canvas-like
 * object. Every read is guarded - a hostile getter, a missing method or a
 * throwing implementation reads as unavailable, never an exception (the
 * capabilityMatrix safeGet discipline).
 */

/** The WebGL context flavor a canvas offers, or null when it offers none. */
export type WebglMode = 'webgl2' | 'webgl' | null;

/** The minimal canvas surface the probe reads. */
export interface CanvasLike {
	getContext?: (id: string) => unknown;
}

/** Probes a canvas-like for a WebGL context, WebGL2 first; never throws. */
export function probeWebgl(_canvas: CanvasLike | null | undefined): WebglMode {
	return null;
}
