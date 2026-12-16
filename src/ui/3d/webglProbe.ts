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
export function probeWebgl(canvas: CanvasLike | null | undefined): WebglMode {
	if (canvas === null || canvas === undefined) return null;

	// The method read itself is guarded: a hostile getter reads as absent.
	let getContext: ((id: string) => unknown) | undefined;
	try {
		const candidate = canvas.getContext;
		if (typeof candidate === 'function') getContext = candidate;
	} catch {
		return null;
	}
	if (getContext === undefined) return null;

	// Each context attempt is guarded and bound to the canvas: jsdom's
	// implementation throws when called unbound, and a broken one must not
	// stop the legacy probe.
	try {
		if (getContext.call(canvas, 'webgl2')) return 'webgl2';
	} catch {
		// Fall through to WebGL1.
	}
	try {
		if (getContext.call(canvas, 'webgl')) return 'webgl';
	} catch {
		return null;
	}
	return null;
}
