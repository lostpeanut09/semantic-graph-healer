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
	export class Vector3 {
		constructor(x?: number, y?: number, z?: number);
		x: number;
		y: number;
		z: number;
		set(x: number, y: number, z: number): this;
		project(camera: Camera): Vector3;
	}

	export class Matrix4 {
		constructor();
		elements: number[];
	}

	export class Color {
		constructor(r?: number | string, g?: number, b?: number);
		r: number;
		g: number;
		b: number;
		setRGB(r: number, g: number, b: number): this;
	}

	export class Object3D {
		name: string;
		position: Vector3;
		visible: boolean;
		children: Object3D[];
		add(...objects: Object3D[]): this;
		remove(...objects: Object3D[]): this;
		lookAt(vector: Vector3): void;
		updateMatrixWorld(force?: boolean): void;
	}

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

	export class InstancedBufferAttribute extends BufferAttribute {
		needsUpdate: boolean;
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

	export class InstancedMesh extends Object3D {
		constructor(geometry: BufferGeometry, material: Material, count: number);
		geometry: BufferGeometry;
		material: Material;
		count: number;
		instanceMatrix: InstancedBufferAttribute;
		instanceColor: InstancedBufferAttribute | null;
		setMatrixAt(index: number, matrix: Matrix4): void;
		setColorAt(index: number, color: Color): void;
		dispose(): void;
	}

	export class LineSegments extends Object3D {
		constructor(geometry?: BufferGeometry, material?: Material);
		geometry: BufferGeometry;
		material: Material;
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
