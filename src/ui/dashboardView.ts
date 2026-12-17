/**
 * The dashboard leaf: an ItemView whose only job is the Svelte mount
 * lifecycle. It owns one store per open (built by the injected factory),
 * mounts once into `contentEl`, and on close unmounts, nulls the handle and
 * disposes the store - a second open mounts fresh exactly once. Row actions
 * leave through the injected `onRepair` callback only; this host holds no
 * vault-write capability (the confirmation-token flow lives in main/commands).
 */
import { ItemView, type WorkspaceLeaf } from 'obsidian';
import { mount, unmount } from 'svelte';
import type { DetectionReport, Finding } from '../core/detection/types';
import type { MocSuggestion } from '../core/analysis/moc';
import Dashboard from './Dashboard.svelte';
import { DashboardStore } from './dashboardStore.svelte';
import type { RationaleSubscriber, RationaleSupplier } from './graphDetail';

/** The one view-type string consumed by both `registerView` and the open command. */
export const DASHBOARD_VIEW_TYPE = 'sgh-dashboard';

/** One dashboard export format: the four named export buttons' values. */
export type DashboardExportFormat = 'csv' | 'json' | 'markdown' | 'health';

/** Injected collaborators: how to build the per-open store, and where row actions go. */
export interface DashboardViewDeps {
	createStore: () => DashboardStore;
	onRepair: (finding: Finding) => void;
	onApplyAll: (selectedIds: readonly string[]) => void;
	onIgnore: (finding: Finding) => void;
	/**
	 * The export trigger. The host passes the format plus the store's current
	 * report snapshot read at click time - never a report captured earlier -
	 * so an export always writes the latest report or nothing (T-09-13).
	 */
	onExport?: (format: DashboardExportFormat, snapshot: DetectionReport | null) => void;
	/** Tribunal rationale supplier for the reasoning tab (sync cache read). */
	rationaleSupplier?: RationaleSupplier;
	/** Store subscription matching the supplier, so late rationales fill the tab. */
	subscribeRationales?: RationaleSubscriber;
	/** Forces a fresh tribunal vote for one finding from the reasoning tab. */
	onReReason?: (findingId: string) => void | Promise<void>;
	/** Hands one finding to the 3D view; absent hides the dashboard's 3D actions. */
	onShow3d?: (finding: Finding) => void;
	/**
	 * Hands one MOC suggestion back to the host's token-gated repair flow.
	 * The view never writes: the host reviews, confirms and applies.
	 */
	onCreateMoc?: (suggestion: MocSuggestion) => void;
}

/** The dashboard leaf: one Svelte mount per open, disposed store per close. */
export class DashboardView extends ItemView {
	override icon = 'activity';

	private component: ReturnType<typeof mount> | null = null;
	private store: DashboardStore | null = null;

	constructor(
		leaf: WorkspaceLeaf,
		private readonly deps: DashboardViewDeps,
	) {
		super(leaf);
	}

	override getViewType(): string {
		return DASHBOARD_VIEW_TYPE;
	}

	override getDisplayText(): string {
		return 'Healing dashboard';
	}

	override async onOpen(): Promise<void> {
		// A second onOpen while open is a no-op: never mount twice into one contentEl.
		if (this.component !== null) return;
		this.store = this.deps.createStore();
		try {
			this.component = mount(Dashboard, {
				target: this.contentEl,
				props: {
					store: this.store,
					onRepair: this.deps.onRepair,
					onApplyAll: this.deps.onApplyAll,
					onIgnore: this.deps.onIgnore,
					onExport: (format: DashboardExportFormat) => {
						this.deps.onExport?.(format, this.store?.report ?? null);
					},
					...(this.deps.rationaleSupplier === undefined
						? {}
						: { rationaleSupplier: this.deps.rationaleSupplier }),
					...(this.deps.subscribeRationales === undefined
						? {}
						: { subscribeRationales: this.deps.subscribeRationales }),
					...(this.deps.onReReason === undefined ? {} : { onReReason: this.deps.onReReason }),
					...(this.deps.onShow3d === undefined ? {} : { onShow3d: this.deps.onShow3d }),
					...(this.deps.onCreateMoc === undefined ? {} : { onCreateMoc: this.deps.onCreateMoc }),
				},
			});
		} catch (error) {
			// A failed mount must not leak the just-subscribed store.
			this.component = null;
			this.store.dispose();
			this.store = null;
			throw error;
		}
	}

	override async onClose(): Promise<void> {
		// Null the handle before awaiting unmount so a concurrent onOpen cannot
		// no-op against a closing view, and dispose in `finally` so a rejecting
		// unmount still drops the store subscription.
		const component = this.component;
		this.component = null;
		try {
			if (component !== null) await unmount(component);
		} finally {
			this.store?.dispose();
			this.store = null;
			this.contentEl.empty();
		}
	}
}
