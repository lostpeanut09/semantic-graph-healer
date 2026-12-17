/**
 * The eager 3D ItemView: it owns the view type and the mount/dispose lifecycle
 * and reaches the three.js payload only through `await import('./view3dEntry')`.
 * Never import the entry statically - that would evaluate 537 KB at startup.
 *
 * Lifecycle rules (mirroring the dashboard leaf):
 * - a second open while mounted is a no-op;
 * - the epoch guards every await: a lazy import or a mount that completes after
 *   close is disposed, never applied to the closed view;
 * - a mount failure renders a plain-text message and leaves the view retryable;
 * - close nulls the handle before disposing and empties the container in finally.
 */
import { ItemView, type WorkspaceLeaf } from 'obsidian';
import type { LodTier } from './lod';
import type { View3dDeps, View3dEntryModule, View3dHandle } from './view3dEntry';

/** The one view-type string consumed by both `registerView` and the open command. */
export const VIEW3D_VIEW_TYPE = 'sgh-3d-view';

/** Prefix of the plain-text failure message; never markup (the container is host DOM). */
const FAILURE_PREFIX = 'The 3D view could not start.';

/** The contentEl surface pop-out migration needs, when the platform provides it. */
interface WindowMigrationHost {
	onWindowMigrated?: (listener: (win: Window) => unknown) => () => void;
}

/** One plain-text line for a failed mount; the detail is optional and never trusted as HTML. */
function failureMessage(error: unknown): string {
	const detail =
		error instanceof Error && error.message.length > 0 ? ` ${error.message}` : '';
	return `${FAILURE_PREFIX}${detail}`;
}

/** The 3D graph leaf: one lazy mount per open, fully disposed per close. */
export class View3d extends ItemView {
	navigation = false;

	private handle: View3dHandle | null = null;
	private pendingFocus: string | undefined = undefined;
	/** Bumped by every open and close; a completion from another epoch is discarded. */
	private epoch = 0;
	/** Unregisters the pop-out migration listener, when the platform provided one. */
	private unregisterMigration: (() => void) | null = null;
	/** Aborts the in-flight mount/layout when the view closes. */
	private abortController: AbortController | null = null;
	/** Hysteresis state scoped to this view instance, not a module global. */
	private readonly lodState: { previousTier: LodTier | null } = { previousTier: null };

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

	/** The one edge to the lazy payload: a dynamic import, overridable by tests. */
	private loadEntry(): Promise<View3dEntryModule> {
		return (this.deps.loadEntry ?? (() => import('./view3dEntry')))();
	}

	override async onOpen(): Promise<void> {
		// A second onOpen while mounted is a no-op: never mount twice into one contentEl.
		if (this.handle !== null) return;
		const epoch = ++this.epoch;
		const controller = new AbortController();
		this.abortController = controller;
		this.registerWindowMigration();
		try {
			const entry = await this.loadEntry();
			// Closed (or reopened) while the lazy import was pending: never mount.
			if (epoch !== this.epoch) return;
			const handle = await entry.openView3d(this.contentEl, {
				...this.deps,
				signal: controller.signal,
				lodState: this.deps.lodState ?? this.lodState,
			});
			if (this.abortController === controller) this.abortController = null;
			// Closed while the mount itself was running: dispose, never apply.
			if (epoch !== this.epoch) {
				handle.dispose();
				return;
			}
			this.handle = handle;
			const pending = this.pendingFocus;
			this.pendingFocus = undefined;
			if (pending !== undefined) handle.focus(pending, true);
		} catch (error) {
			if (this.abortController === controller) this.abortController = null;
			// A stale failure must not paint over a newer open (or a closed view).
			if (epoch !== this.epoch) return;
			this.renderFailure(error);
		}
	}

	override async onClose(): Promise<void> {
		// Bump the epoch first so a concurrent open's completion is discarded, then
		// null the handle before disposing so a concurrent onOpen cannot no-op
		// against a closing view. Finally empties even when dispose throws.
		this.epoch += 1;
		this.abortController?.abort();
		this.abortController = null;
		this.unregisterMigration?.();
		this.unregisterMigration = null;
		const handle = this.handle;
		this.handle = null;
		try {
			handle?.dispose();
		} finally {
			this.contentEl.empty();
		}
	}

	/** Registers the pop-out migration listener once, when the platform provides it. */
	private registerWindowMigration(): void {
		if (this.unregisterMigration !== null) return;
		const host = this.contentEl as HTMLElement & WindowMigrationHost;
		if (typeof host.onWindowMigrated !== 'function') return;
		this.unregisterMigration = host.onWindowMigrated((win) => {
			void this.handleWindowMigrated(win);
		});
	}

	/**
	 * Pop-out migration: the mount disposes its old-document renderer and
	 * re-opens against the new window's document. Epoch-guarded like onOpen;
	 * closed-during-remount disposes whatever the reopen installed.
	 */
	async handleWindowMigrated(win: Window): Promise<void> {
		const epoch = this.epoch;
		const handle = this.handle;
		if (handle === null) return;
		try {
			await handle.reopen(win);
			if (epoch !== this.epoch) handle.dispose();
		} catch (error) {
			if (epoch !== this.epoch) return;
			this.renderFailure(error);
		}
	}

	/** Focuses a note when mounted; stores it for the mount when not. Undefined is a no-op. */
	focusNote(path?: string): void {
		if (path === undefined) return;
		if (this.handle !== null) {
			this.handle.focus(path);
			return;
		}
		this.pendingFocus = path;
	}

	/** Replaces the container content with one plain-text paragraph. */
	private renderFailure(error: unknown): void {
		this.contentEl.empty();
		this.contentEl.createEl('p', {
			cls: 'sgh-3d-failure',
			text: failureMessage(error),
		});
	}
}
