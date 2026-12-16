/**
 * The eager 3D ItemView: it owns the view type and the mount/dispose lifecycle
 * and reaches the three.js payload only through `await import('./view3dEntry')`.
 * Never import the entry statically - that would evaluate 537 KB at startup.
 */
import { ItemView, type WorkspaceLeaf } from 'obsidian';
import type { View3dDeps, View3dHandle } from './view3dEntry';

/** The one view-type string consumed by both `registerView` and the open command. */
export const VIEW3D_VIEW_TYPE = 'sgh-3d-view';

/** The 3D graph leaf: one lazy mount per open, fully disposed per close. */
export class View3d extends ItemView {
	navigation = false;

	private handle: View3dHandle | null = null;
	private pendingFocus: string | undefined;

	constructor(
		leaf: WorkspaceLeaf,
		private readonly deps: View3dDeps,
	) {
		super(leaf);
	}

	override getViewType(): string {
		return VIEW3D_VIEW_TYPE;
	}

	override getDisplayText(): string {
		return '3D graph';
	}

	override async onOpen(): Promise<void> {
		// Stub: the RED phase of the tracer.
	}

	override async onClose(): Promise<void> {
		// Stub: the RED phase of the tracer.
	}

	/** Focuses a note when mounted; stores it for the mount when not. Undefined is a no-op. */
	focusNote(path?: string): void {
		if (path === undefined) return;
		this.pendingFocus = path;
	}
}
