/**
 * Minimal ambient typings for three.js.
 *
 * three ships no TypeScript types, and @types/three is deliberately NOT a
 * dependency: this phase makes no dependency changes (T-11-SC). This shim
 * declares only the subset the 3D view imports - extend it when a plan imports
 * a new member, never widen it blindly. `npm run typecheck` is the gate that
 * keeps it honest: an undeclared member fails the build.
 */
declare module 'three' {
	export class Vector2 {
		constructor(x?: number, y?: number);
		x: number;
		y: number;
		set(x: number, y: number): this;
	}

	export class Vector3 {
		constructor(x?: number, y?: number, z?: number);
		x: number;
		y: number;
		z: number;
		set(x: number, y: number, z: number): this;
		copy(vector: Vector3): this;
		distanceTo(vector: Vector3): number;
		project(camera: Camera): Vector3;
	}

	export class Euler {
		constructor(x?: number, y?: number, z?: number, order?: string);
		x: number;
		y: number;
		z: number;
		set(x: number, y: number, z: number, order?: string): this;
	}

	export class Quaternion {
		constructor(x?: number, y?: number, z?: number, w?: number);
		setFromEuler(euler: Euler): this;
		identity(): this;
	}

	export class Matrix4 {
		constructor();
		elements: number[];
		identity(): this;
		makeTranslation(x: number, y: number, z: number): this;
		makeScale(x: number, y: number, z: number): this;
		compose(position: Vector3, quaternion: Quaternion, scale: Vector3): this;
	}

	export class Color {
		constructor(r?: number | string, g?: number, b?: number);
		r: number;
		g: number;
		b: number;
		set(color: Color | string | number): this;
		setRGB(r: number, g: number, b: number): this;
	}

	export class Object3D {
		name: string;
		position: Vector3;
		rotation: Euler;
		scale: Vector3;
		quaternion: Quaternion;
		visible: boolean;
		children: Object3D[];
		add(...objects: Object3D[]): this;
		remove(...objects: Object3D[]): this;
		lookAt(vector: Vector3): void;
		getWorldDirection(target: Vector3): Vector3;
		updateMatrixWorld(force?: boolean): void;
		traverse(callback: (object: Object3D) => void): void;
	}

	export class Group extends Object3D {}

	export class Scene extends Object3D {
		background: Color | null;
	}

	export class Camera extends Object3D {}

	export class PerspectiveCamera extends Camera {
		constructor(fov?: number, aspect?: number, near?: number, far?: number);
		aspect: number;
		updateProjectionMatrix(): void;
	}

	export class BufferAttribute {
		constructor(array: ArrayLike<number>, itemSize: number, normalized?: boolean);
		needsUpdate: boolean;
		readonly array: Float32Array;
		readonly count: number;
	}

	export class Float32BufferAttribute extends BufferAttribute {
		constructor(array: ArrayLike<number>, itemSize: number);
	}

	export class BufferGeometry {
		setAttribute(name: string, attribute: BufferAttribute): this;
		getAttribute(name: string): BufferAttribute;
		dispose(): void;
	}

	export class Material {
		constructor(params?: { [key: string]: unknown });
		dispose(): void;
	}

	export class MeshBasicMaterial extends Material {
		constructor(params?: {
			color?: Color | number;
			vertexColors?: boolean;
			transparent?: boolean;
			opacity?: number;
		});
	}

	export class LineBasicMaterial extends Material {
		constructor(params?: {
			color?: Color | number;
			vertexColors?: boolean;
			transparent?: boolean;
			opacity?: number;
		});
	}

	export class SphereGeometry extends BufferGeometry {
		constructor(radius?: number, widthSegments?: number, heightSegments?: number);
	}

	export class Mesh extends Object3D {
		constructor(geometry?: BufferGeometry, material?: Material);
		geometry: BufferGeometry;
		material: Material;
	}

	export class InstancedMesh extends Mesh {
		constructor(geometry: BufferGeometry, material: Material, count: number);
		count: number;
		instanceMatrix: BufferAttribute;
		instanceColor: BufferAttribute | null;
		setMatrixAt(index: number, matrix: Matrix4): void;
		setColorAt(index: number, color: Color): void;
		dispose(): void;
	}

	export class LineSegments extends Object3D {
		constructor(geometry?: BufferGeometry, material?: Material);
		geometry: BufferGeometry;
		material: Material;
	}

	export interface Intersection {
		distance: number;
		point: Vector3;
		object: Object3D;
		instanceId?: number;
		index?: number;
	}

	export class Raycaster {
		constructor();
		setFromCamera(coords: Vector2, camera: Camera): void;
		intersectObject(object: Object3D, recursive?: boolean): Intersection[];
	}

	export class WebGLRenderer {
		constructor(params?: {
			canvas?: HTMLCanvasElement;
			antialias?: boolean;
			alpha?: boolean;
			powerPreference?: string;
		});
		domElement: HTMLCanvasElement;
		setSize(width: number, height: number, updateStyle?: boolean): void;
		setPixelRatio(ratio: number): void;
		render(scene: Scene, camera: Camera): void;
		dispose(): void;
		forceContextLoss(): void;
	}
}
