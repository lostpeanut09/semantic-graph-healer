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

const TAU = Math.PI * 2;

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

/** A finite number, or the fallback when the input is NaN/Infinity. */
function finiteOr(value: number, fallback: number): number {
	return Number.isFinite(value) ? value : fallback;
}

/** Clamps into [min, max]; an inverted pair still yields a finite value. */
function clamp(value: number, min: number, max: number): number {
	if (min > max) return min;
	return Math.min(max, Math.max(min, value));
}

/** A sanitized limit set: non-negative distances, a polar floor in [0, PI/2]. */
interface ClampedLimits {
	readonly minDistance: number;
	readonly maxDistance: number;
	readonly minPolar: number;
	readonly rotateSpeed: number;
	readonly zoomSpeed: number;
}

function clampLimits(limits: OrbitLimits): ClampedLimits {
	const minDistance = Math.max(0, finiteOr(limits.minDistance, 0));
	const maxDistance = Math.max(minDistance, finiteOr(limits.maxDistance, minDistance));
	return {
		minDistance,
		maxDistance,
		minPolar: clamp(finiteOr(limits.minPolar, 0), 0, Math.PI / 2),
		rotateSpeed: finiteOr(limits.rotateSpeed, 0),
		zoomSpeed: finiteOr(limits.zoomSpeed, 0),
	};
}

/** Wraps an angle into (-PI, PI]; a non-finite angle reads as 0. */
function wrapAzimuth(azimuth: number): number {
	if (!Number.isFinite(azimuth)) return 0;
	const wrapped = ((((azimuth + Math.PI) % TAU) + TAU) % TAU) - Math.PI;
	// The half-open formula yields [-PI, PI); the contract is (-PI, PI].
	return wrapped === -Math.PI ? Math.PI : wrapped;
}

/** The state with every field finite and inside its limit (totality guard). */
function sanitize(state: OrbitState, limits: ClampedLimits): OrbitState {
	const polarMin = limits.minPolar;
	return {
		azimuth: wrapAzimuth(state.azimuth),
		polar: clamp(finiteOr(state.polar, Math.PI / 2), polarMin, Math.PI - polarMin),
		distance: clamp(
			finiteOr(state.distance, limits.minDistance),
			limits.minDistance,
			limits.maxDistance,
		),
		target: [
			finiteOr(state.target[0], 0),
			finiteOr(state.target[1], 0),
			finiteOr(state.target[2], 0),
		],
	};
}

/** The unit view direction (target to camera) for a state. */
function forwardVector(state: OrbitState): [number, number, number] {
	const sinPolar = Math.sin(state.polar);
	return [
		sinPolar * Math.sin(state.azimuth),
		Math.cos(state.polar),
		sinPolar * Math.cos(state.azimuth),
	];
}

/** The camera's right vector: up x forward, with a fixed fallback at the poles. */
function rightVector(forward: [number, number, number]): [number, number, number] {
	// up = (0, 1, 0): up x forward = (forward.z, 0, -forward.x)
	const right: [number, number, number] = [forward[2], 0, -forward[0]];
	const length = Math.hypot(right[0], right[1], right[2]);
	if (!(length > 1e-9)) return [1, 0, 0];
	return [right[0] / length, right[1] / length, right[2] / length];
}

/** Applies one input to the state; clamped, finite and total (never throws). */
export function applyOrbit(
	state: OrbitState,
	input: OrbitInput,
	limits: OrbitLimits = THREE_D_CONSTANTS.camera,
): OrbitState {
	const clamped = clampLimits(limits);
	const current = sanitize(state, clamped);

	switch (input.type) {
		case 'drag': {
			if (!Number.isFinite(input.dx) || !Number.isFinite(input.dy)) return state;
			return {
				...current,
				azimuth: wrapAzimuth(current.azimuth + input.dx * clamped.rotateSpeed),
				polar: clamp(
					current.polar + input.dy * clamped.rotateSpeed,
					clamped.minPolar,
					Math.PI - clamped.minPolar,
				),
			};
		}
		case 'wheel': {
			if (!Number.isFinite(input.delta)) return state;
			return {
				...current,
				// Multiplicative: each notch scales the distance, so zooming is
				// proportional at every scale and the bounds hold after any count.
				distance: clamp(
					current.distance * Math.exp(input.delta * clamped.zoomSpeed),
					clamped.minDistance,
					clamped.maxDistance,
				),
			};
		}
		case 'pan': {
			if (!Number.isFinite(input.dx) || !Number.isFinite(input.dy)) return state;
			const forward = forwardVector(current);
			const right = rightVector(forward);
			// The camera's up vector: forward x right.
			const up: [number, number, number] = [
				forward[1] * right[2] - forward[2] * right[1],
				forward[2] * right[0] - forward[0] * right[2],
				forward[0] * right[1] - forward[1] * right[0],
			];
			const scale = current.distance * clamped.rotateSpeed;
			return {
				...current,
				// The offset lies in the camera plane: perpendicular to forward,
				// so the distance to the target is unchanged by construction.
				target: [
					current.target[0] + (right[0] * input.dx - up[0] * input.dy) * scale,
					current.target[1] + (right[1] * input.dx - up[1] * input.dy) * scale,
					current.target[2] + (right[2] * input.dx - up[2] * input.dy) * scale,
				],
			};
		}
		default:
			return state;
	}
}

/** The cartesian camera position for a state (spherical to cartesian). */
export function cameraPosition(state: OrbitState): [number, number, number] {
	const azimuth = wrapAzimuth(state.azimuth);
	const polar = clamp(finiteOr(state.polar, Math.PI / 2), 0, Math.PI);
	const distance = Math.max(0, finiteOr(state.distance, 0));
	const sinPolar = Math.sin(polar);
	return [
		finiteOr(state.target[0], 0) + distance * sinPolar * Math.sin(azimuth),
		finiteOr(state.target[1], 0) + distance * Math.cos(polar),
		finiteOr(state.target[2], 0) + distance * sinPolar * Math.cos(azimuth),
	];
}

/** Linear focus interpolation, clamped to [0, 1] and exact at t = 1. */
export function focusTween(
	from: readonly [number, number, number],
	to: readonly [number, number, number],
	t: number,
): [number, number, number] {
	const progress = clamp(finiteOr(t, 0), 0, 1);
	// The endpoint is copied verbatim so t = 1 lands exactly, not approximately.
	if (progress === 1) return [to[0], to[1], to[2]];
	return [
		from[0] + (to[0] - from[0]) * progress,
		from[1] + (to[1] - from[1]) * progress,
		from[2] + (to[2] - from[2]) * progress,
	];
}

/** Registers pointer/wheel handlers on `element`; the returned detach removes exactly those. */
export function attachOrbit(
	element: HTMLElement,
	state: OrbitState,
	onChange: (next: OrbitState) => void,
	limits: OrbitLimits = THREE_D_CONSTANTS.camera,
): () => void {
	let current = state;
	let dragging = false;
	let lastX = 0;
	let lastY = 0;
	const listeners: Array<[string, EventListener]> = [];

	const register = (type: string, listener: EventListener): void => {
		element.addEventListener(type, listener);
		listeners.push([type, listener]);
	};

	const apply = (input: OrbitInput): void => {
		const next = applyOrbit(current, input, limits);
		// An ignored input returns the same reference: no spurious notification.
		if (next === current) return;
		current = next;
		onChange(next);
	};

	register(
		'pointerdown',
		((event: PointerEvent) => {
			dragging = true;
			lastX = finiteOr(event.clientX, 0);
			lastY = finiteOr(event.clientY, 0);
		}) as EventListener,
	);
	register(
		'pointermove',
		((event: PointerEvent) => {
			if (!dragging) return;
			const x = finiteOr(event.clientX, lastX);
			const y = finiteOr(event.clientY, lastY);
			const dx = x - lastX;
			const dy = y - lastY;
			lastX = x;
			lastY = y;
			apply(event.shiftKey ? { type: 'pan', dx, dy } : { type: 'drag', dx, dy });
		}) as EventListener,
	);
	register('pointerup', () => {
		dragging = false;
	});
	register('pointerleave', () => {
		dragging = false;
	});
	register(
		'wheel',
		((event: WheelEvent) => {
			event.preventDefault();
			apply({ type: 'wheel', delta: event.deltaY });
		}) as EventListener,
	);

	return () => {
		for (const [type, listener] of listeners) element.removeEventListener(type, listener);
		listeners.length = 0;
	};
}
