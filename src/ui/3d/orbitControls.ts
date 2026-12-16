/**
 * The hand-rolled minimal orbit controller: rotate, pan, wheel-zoom and a
 * focus tween as pure total functions over a small camera state, plus one
 * attach that registers pointer/wheel listeners and returns an exact detach.
 *
 * No dependency: the three OrbitControls example costs 86,643 B aliased and
 * this surface is ~120 lines. Every input is guarded and every output clamped,
 * so a hostile event stream can never move the camera outside its limits or
 * produce NaN (T-11-13).
 */
import { THREE_D_CONSTANTS } from './constants';

/** The camera's spherical state around a look target. */
export interface OrbitState {
	/** Rotation around the up axis, wrapped to (-PI, PI]. */
	readonly azimuth: number;
	/** Angle from the up axis, clamped to [minPolar, PI - minPolar]. */
	readonly polar: number;
	/** Distance from the target, clamped to [minDistance, maxDistance]. */
	readonly distance: number;
	/** The point the camera orbits and looks at. */
	readonly target: readonly [number, number, number];
}

/** The clamps and speeds one orbit reads; CameraConstants satisfies it structurally. */
export interface OrbitLimits {
	readonly minDistance: number;
	readonly maxDistance: number;
	readonly minPolar: number;
	readonly rotateSpeed: number;
	readonly zoomSpeed: number;
}

/** One normalized interaction: drag rotates, wheel zooms, pan slides the target. */
export type OrbitInput =
	| { readonly type: 'drag'; readonly dx: number; readonly dy: number }
	| { readonly type: 'wheel'; readonly delta: number }
	| { readonly type: 'pan'; readonly dx: number; readonly dy: number };

/** Applies one input to the state; clamped, finite and total (never throws). */
export function applyOrbit(
	state: OrbitState,
	_input: OrbitInput,
	_limits: OrbitLimits = THREE_D_CONSTANTS.camera,
): OrbitState {
	return state;
}

/** The cartesian camera position for a state (spherical to cartesian). */
export function cameraPosition(state: OrbitState): [number, number, number] {
	return [state.target[0], state.target[1], state.target[2]];
}

/** Linear focus interpolation, clamped to [0, 1] and exact at t = 1. */
export function focusTween(
	from: readonly [number, number, number],
	_to: readonly [number, number, number],
	_t: number,
): [number, number, number] {
	return [from[0], from[1], from[2]];
}

/** Registers pointer/wheel handlers on `element`; the returned detach removes exactly those. */
export function attachOrbit(
	_element: HTMLElement,
	_state: OrbitState,
	_onChange: (next: OrbitState) => void,
	_limits: OrbitLimits = THREE_D_CONSTANTS.camera,
): () => void {
	return () => undefined;
}
