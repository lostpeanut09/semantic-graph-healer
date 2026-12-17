<script lang="ts">
	import { onDestroy, tick } from 'svelte';
	import type { FileOutcome } from '../core/repair/repairPlan';
	import type { Finding } from '../core/detection/types';
	import type { MocSuggestion } from '../core/analysis/moc';
	import type { DashboardStore } from './dashboardStore.svelte';
	import type { DashboardExportFormat } from './dashboardView';
	import { DETECTOR_FILTER_OPTIONS, type DashboardFilters } from './filters';
	import AnalysisTable from './AnalysisTable.svelte';
	import FindingRow from './FindingRow.svelte';
	import GraphPopup from './GraphPopup.svelte';
	import ReasoningShell from './ReasoningShell.svelte';
	import {
		NULL_RATIONALE_SUPPLIER,
		buildNodeDetail,
		type GraphLinkDetail,
		type GraphNodeDetail,
		type RationaleSubscriber,
		type RationaleSupplier,
	} from './graphDetail';
	import { ROW_HEIGHT, computeWindow, sliceWindow } from './virtualList';

	interface Props {
		store: DashboardStore;
		onRepair: (finding: Finding) => void;
		onApplyAll: (selectedIds: readonly string[]) => void;
		onIgnore: (finding: Finding) => void;
		/**
		 * The export trigger: receives only the format. The view host supplies
		 * the store's live report snapshot at click time, so the handler never
		 * writes a stale captured report (T-09-13).
		 */
		onExport?: (format: DashboardExportFormat) => void;
		/** Injected viewport geometry for tests (jsdom has no layout engine). */
		viewportHeightOverride?: number;
		/**
		 * Resolves tribunal rationale per finding id. Defaults to the constant
		 * null supplier this phase - no producer is invented here.
		 */
		rationaleSupplier?: RationaleSupplier;
		/**
		 * Fires whenever the supplier's backing cache stores a rationale, so
		 * warming that completes after this view opened still fills the
		 * reasoning tab. Absent keeps the supplier a one-shot read.
		 */
		subscribeRationales?: RationaleSubscriber;
		/** Forces a fresh tribunal vote for one finding (Re-reason); absent hides the control. */
		onReReason?: (findingId: string) => void | Promise<void>;
		/** Hands one finding to the 3D view; absent hides the row's 3D action. */
		onShow3d?: (finding: Finding) => void;
		/** Hands one MOC suggestion to the repair token flow; absent renders rows read-only. */
		onCreateMoc?: (suggestion: MocSuggestion) => void;
	}

	let {
		store,
		onRepair,
		onApplyAll,
		onIgnore,
		onExport = () => undefined,
		viewportHeightOverride,
		rationaleSupplier = NULL_RATIONALE_SUPPLIER,
		subscribeRationales,
		onReReason,
		onShow3d,
		onCreateMoc,
	}: Props = $props();

	// --- Dashboard tabs ------------------------------------------------------------------
	// Findings is the default tab; the reasoning tab shows the selected finding
	// through the injected supplier; the analysis tab is a read-only projection
	// of the store report's metrics.
	let activeTab = $state<'findings' | 'analysis' | 'reasoning'>('findings');

	const TAB_ORDER = ['findings', 'analysis', 'reasoning'] as const;

	/**
	 * APG tablist keyboard contract: Left/Right move between tabs (wrapping),
	 * Home/End jump to the ends; selection follows focus (automatic
	 * activation), and the newly selected tab takes focus. Roving tabindex
	 * keeps exactly the selected tab in the page tab order.
	 */
	function onTabsKeydown(event: KeyboardEvent): void {
		const index = TAB_ORDER.indexOf(activeTab);
		let nextIndex: number;
		switch (event.key) {
			case 'ArrowRight':
				nextIndex = (index + 1) % TAB_ORDER.length;
				break;
			case 'ArrowLeft':
				nextIndex = (index - 1 + TAB_ORDER.length) % TAB_ORDER.length;
				break;
			case 'Home':
				nextIndex = 0;
				break;
			case 'End':
				nextIndex = TAB_ORDER.length - 1;
				break;
			default:
				return;
		}
		event.preventDefault();
		const nextTab = TAB_ORDER[nextIndex] as (typeof TAB_ORDER)[number];
		activeTab = nextTab;
		const buttons = event.currentTarget.querySelectorAll<HTMLElement>('.sgh-dashboard-tab');
		buttons[nextIndex]?.focus();
	}
	let selectedFinding = $state<Finding | null>(null);
	// Re-reason refresh: the tick is read inside the derived so incrementing it
	// after the awaited callback re-reads the (replaced) supplier entry.
	let rationaleTick = $state(0);
	// Warming fill: the supplier reads a plain Map the derived cannot track,
	// so every cache store bumps the same tick through the subscription -
	// a rationale landing after mount re-renders without a re-selection.
	$effect(() => {
		if (subscribeRationales === undefined) return;
		return subscribeRationales(() => {
			rationaleTick += 1;
		});
	});
	const selectedRationale = $derived.by(() => {
		void rationaleTick;
		return selectedFinding === null ? null : rationaleSupplier(selectedFinding.id);
	});

	async function onRereason(findingId: string): Promise<void> {
		try {
			await onReReason?.(findingId);
		} finally {
			rationaleTick += 1;
		}
	}

	function onReasoning(finding: Finding): void {
		selectedFinding = finding;
		activeTab = 'reasoning';
	}

	// One analysis source for the table: the analysis report once the analysis
	// pass has run, else the detection report as the pre-analysis fallback.
	// Metrics, note count and completeness all come from that single source.
	const analysisSource = $derived(store.analysisReport);
	const analysisMetrics = $derived(analysisSource?.metrics ?? store.report?.metrics ?? []);
	const analysisTotalNotes = $derived(analysisSource?.summary.notes ?? store.report?.graph.nodes ?? 0);
	// The analysis report states its own completeness - the UI never re-derives
	// it from counts, which would overclaim when a list is short for other reasons.
	const analysisTruncated = $derived(
		analysisSource === null
			? analysisMetrics.length < analysisTotalNotes
			: analysisSource.truncated.metrics === true,
	);
	// MOC suggestions ride the analysis report; the section is outside the
	// findings list, so its rows never join the roving-tabindex registry.
	const mocSuggestions = $derived(store.mocSuggestions);
	// Keyed rows with an occurrence suffix: community plus title keeps a
	// surviving row's DOM identity across reports, and the suffix keeps a
	// verbatim duplicate (hostile or imported data) from throwing Svelte's
	// each_key_duplicate and blanking the dashboard.
	const mocRows = $derived.by(() => {
		const seen = new Map<string, number>();
		return mocSuggestions.map((moc) => {
			const base = `${moc.community}\u0000${moc.suggestedTitle}`;
			const occurrence = seen.get(base) ?? 0;
			seen.set(base, occurrence + 1);
			return { moc, key: `${base}\u0000${occurrence}` };
		});
	});

	// --- Graph popup ---------------------------------------------------------------------
	// Node detail derives from the invoking finding's first path: its metric
	// record (absent fields stay absent) plus co-occurring findings sharing
	// that path as top links. Closing returns focus to the invoking row
	// through the bind:this registry.
	let popupNode = $state<GraphNodeDetail | null>(null);
	let popupLink = $state<GraphLinkDetail | null>(null);
	let popupFindingId = $state<string | null>(null);

	function onGraph(finding: Finding): void {
		const path = finding.notes[0] ?? '';
		const metric = store.report?.metrics.find((record) => record.path === path) ?? null;
		const coOccurring = store.findings.filter((other) => other.notes.includes(path));
		popupNode = buildNodeDetail(metric, path, coOccurring);
		popupLink = null;
		popupFindingId = finding.id;
	}

	function onSelectLink(linkDetail: GraphLinkDetail): void {
		popupLink = linkDetail;
	}

	// Escape closes the popup wherever focus currently is: the popup is inline
	// in the dashboard DOM (non-modal, no focus trap), so its own subtree
	// handler cannot be the only path. The listener lives only while open.
	$effect(() => {
		if (popupNode === null) return;
		const onWindowKeydown = (event: KeyboardEvent): void => {
			if (event.key === 'Escape') closePopup();
		};
		window.addEventListener('keydown', onWindowKeydown);
		return () => {
			window.removeEventListener('keydown', onWindowKeydown);
		};
	});

	function closePopup(): void {
		const invokingId = popupFindingId;
		popupNode = null;
		popupLink = null;
		popupFindingId = null;
		if (invokingId !== null) {
			void tick().then(() => {
				rowEls.get(invokingId)?.focus({ preventScroll: true });
			});
		}
	}

	// Health axes render as percent text, never color-only.
	function percent(value: number): string {
		return `${Math.round(value * 100)}%`;
	}

	/** First three members plus an overflow count: the MOC row's only path preview. */
	function memberPreview(moc: MocSuggestion): string {
		const shown = moc.members.slice(0, 3).join(', ');
		const rest = moc.members.length - 3;
		return rest > 0 ? `${shown} +${rest} more` : shown;
	}

	// Per-item batch state counts projected from the last repair report's
	// per-file outcomes: written files applied; the restored family (an undo
	// or rollback) reported as restored, never as failures; everything else
	// failed. BatchReport carries no skipped/pending counts, so none are shown.
	function batchCounts(files: readonly { outcome: FileOutcome }[]): string {
		let applied = 0;
		let restored = 0;
		let failed = 0;
		for (const file of files) {
			if (file.outcome === 'written') applied += 1;
			else if (file.outcome === 'restored' || file.outcome === 'rolled-back' || file.outcome === 'already-restored') {
				restored += 1;
			} else failed += 1;
		}
		return `${applied} applied, ${restored} restored, ${failed} failed`;
	}

	// --- Virtualized findings window -------------------------------------------------
	// The scroll container holds a spacer sized to the full filtered count; only
	// the computed window renders inside it, offset by the same math. Scroll
	// reads are rAF-coalesced through one pending-frame flag, cancelled on
	// unmount. Viewport height is measured from the container (resize-observed
	// in production); tests inject it through the override prop instead.
	let scrollTopState = $state(0);
	let measuredHeight = $state(0);
	let scrollEl: HTMLElement | null = $state(null);
	let framePending = false;
	let frameId = 0;

	const filtered = $derived(store.filteredFindings);

	function effectiveViewport(): number {
		return viewportHeightOverride ?? (measuredHeight > 0 ? measuredHeight : 440);
	}

	const win = $derived(
		computeWindow({
			scrollTop: scrollTopState,
			viewportHeight: effectiveViewport(),
			rowCount: filtered.length,
		}),
	);
	const visibleFindings = $derived(sliceWindow(filtered, win));

	function onListScroll(): void {
		if (framePending) return;
		framePending = true;
		const apply = (): void => {
			framePending = false;
			if (scrollEl !== null) scrollTopState = scrollEl.scrollTop;
		};
		if (typeof requestAnimationFrame === 'function') {
			frameId = requestAnimationFrame(apply);
		} else {
			apply();
		}
	}

	onDestroy(() => {
		if (framePending && typeof cancelAnimationFrame === 'function') {
			cancelAnimationFrame(frameId);
		}
		framePending = false;
	});

	$effect(() => {
		const el = scrollEl;
		// A remounted container (tab round-trip) starts at scrollTop 0; sync the
		// window state to the element that actually exists instead of trusting
		// the offset kept from the unmounted one.
		if (el === null) {
			scrollTopState = 0;
			return;
		}
		scrollTopState = el.scrollTop;
		if (typeof ResizeObserver === 'undefined') return;
		measuredHeight = el.clientHeight;
		const observer = new ResizeObserver(() => {
			measuredHeight = el.clientHeight;
		});
		observer.observe(el);
		return () => {
			observer.disconnect();
		};
	});

	// A new report or any filter change restarts the list at the top: the
	// previous scroll depth has no meaning for the new derived slice.
	$effect(() => {
		void store.filters;
		void store.findings;
		scrollTopState = 0;
		if (scrollEl !== null) scrollEl.scrollTop = 0;
	});

	// --- Roving tabindex and keyboard travel -------------------------------------------
	// Exactly one row is a tab stop at a time; its buttons follow. Arrow/Home/End
	// moves adjust scrollTop first, then focus the row element through the
	// bind:this registry after the tick, so focus never lands on an unmounted
	// node. When the focused finding disappears, focus moves to the next
	// surviving row (else the previous, else the list container) - never body.
	let focusedId = $state<string | null>(null);
	let focusInside = $state(false);
	let lastFocusedIndex = 0;
	const rowEls = new Map<string, HTMLElement>();

	function registerRow(id: string, el: HTMLElement | null): void {
		if (el !== null) rowEls.set(id, el);
		else rowEls.delete(id);
	}

	const effectiveFocusedId = $derived.by(() => {
		if (focusedId !== null && filtered.some((finding) => finding.id === focusedId)) {
			return focusedId;
		}
		return filtered[0]?.id ?? null;
	});

	function ensureFocusedVisible(index: number): void {
		const top = index * ROW_HEIGHT;
		const viewport = effectiveViewport();
		if (top < scrollTopState) scrollTopState = top;
		else if (top + ROW_HEIGHT > scrollTopState + viewport) {
			scrollTopState = top + ROW_HEIGHT - viewport;
		}
		if (scrollEl !== null) scrollEl.scrollTop = scrollTopState;
	}

	async function focusRowAt(index: number): Promise<void> {
		ensureFocusedVisible(index);
		await tick();
		const finding = filtered[index];
		if (finding !== undefined) rowEls.get(finding.id)?.focus({ preventScroll: true });
	}

	function moveFocusTo(index: number): void {
		const finding = filtered[index];
		if (finding === undefined) return;
		focusedId = finding.id;
		lastFocusedIndex = index;
		void focusRowAt(index);
	}

	function onListKeydown(event: KeyboardEvent): void {
		if (filtered.length === 0) return;
		const current = effectiveFocusedId;
		let index = current === null ? 0 : filtered.findIndex((finding) => finding.id === current);
		if (index < 0) index = 0;
		const lastIndex = filtered.length - 1;
		switch (event.key) {
			case 'ArrowDown':
				event.preventDefault();
				moveFocusTo(Math.min(index + 1, lastIndex));
				break;
			case 'ArrowUp':
				event.preventDefault();
				moveFocusTo(Math.max(index - 1, 0));
				break;
			case 'Home':
				event.preventDefault();
				moveFocusTo(0);
				break;
			case 'End':
				event.preventDefault();
				moveFocusTo(lastIndex);
				break;
			case 'Enter': {
				// Only a keydown on the row element itself activates Repair: a
				// keydown bubbling from a row control (button/checkbox) belongs
				// to that control's own browser activation, never to the row.
				if (!(event.target instanceof HTMLElement) || !event.target.classList.contains('sgh-finding-row')) {
					break;
				}
				event.preventDefault();
				const finding = filtered[index];
				if (finding !== undefined) onRepair(finding);
				break;
			}
			case ' ':
			case 'Spacebar': {
				if (!(event.target instanceof HTMLElement) || !event.target.classList.contains('sgh-finding-row')) {
					break;
				}
				event.preventDefault();
				const finding = filtered[index];
				if (finding !== undefined) store.toggleSelection(finding.id);
				break;
			}
			default:
				break;
		}
	}

	function onListFocusOut(event: FocusEvent): void {
		// A removal-induced blur reports no related target; keep focusInside so
		// the survivor rule below can still land focus deterministically.
		const next = event.relatedTarget;
		if (next instanceof Node && scrollEl !== null && !scrollEl.contains(next)) {
			focusInside = false;
		}
	}

	$effect(() => {
		const list = filtered;
		const currentId = focusedId;
		if (list.length === 0) {
			if (focusInside) {
				void tick().then(() => {
					scrollEl?.focus({ preventScroll: true });
				});
			}
			return;
		}
		const index = currentId === null ? -1 : list.findIndex((finding) => finding.id === currentId);
		if (index >= 0) {
			lastFocusedIndex = index;
			return;
		}
		const survivorIndex = Math.min(lastFocusedIndex, list.length - 1);
		const survivor = list[survivorIndex];
		if (survivor === undefined) return;
		const hadFocused = currentId !== null;
		focusedId = survivor.id;
		if (hadFocused && focusInside) {
			ensureFocusedVisible(survivorIndex);
			void tick().then(() => {
				rowEls.get(survivor.id)?.focus({ preventScroll: true });
			});
		}
	});

	// Wheel-scrolling the focused row out of the rendered window unmounts its
	// element and drops focus to <body>; the survivor rule above only covers
	// removal from the filtered list. Land focus on the list container (its
	// tabindex="-1" exists for this) so keyboard travel resumes from a known
	// element instead of body. Deliberate mouse scrolling is never fought:
	// the window is left where the user put it.
	$effect(() => {
		const visible = visibleFindings;
		if (!focusInside || focusedId === null) return;
		if (visible.some((finding) => finding.id === focusedId)) return;
		if (!filtered.some((finding) => finding.id === focusedId)) return;
		void tick().then(() => {
			if (document.activeElement === document.body) {
				scrollEl?.focus({ preventScroll: true });
			}
		});
	});
</script>

<div class="sgh-dashboard">
	{#if store.health}
		<div class="sgh-dashboard-health">
			<span>Connectivity {percent(store.health.connectivity)}</span>
			<span>Link integrity {percent(store.health.linkIntegrity)}</span>
			<span>Structure {percent(store.health.structure)}</span>
			<span>Freshness {percent(store.health.freshness)}</span>
		</div>
	{/if}
	<div class="sgh-dashboard-controls">
		<select
			class="sgh-dashboard-kind-filter"
			aria-label="Filter by finding kind"
			value={store.filters.kind}
			onchange={(event) =>
				store.setFilters({ kind: event.currentTarget.value as DashboardFilters['kind'] })}
		>
			<option value="all">All kinds</option>
			{#each DETECTOR_FILTER_OPTIONS as kind (kind)}
				<option value={kind}>{kind}</option>
			{/each}
		</select>
		<input
			type="number"
			class="sgh-dashboard-confidence-filter"
			aria-label="Minimum confidence"
			min="0"
			max="1"
			step="0.05"
			value={store.filters.minConfidence}
			oninput={(event) => store.setFilters({ minConfidence: Number(event.currentTarget.value) || 0 })}
		/>
		<input
			type="text"
			class="sgh-dashboard-query-filter"
			aria-label="Filter findings by text"
			placeholder="Filter findings"
			value={store.filters.query}
			oninput={(event) => store.setFilters({ query: event.currentTarget.value })}
		/>
		<button type="button" class="sgh-dashboard-reset" onclick={() => store.resetFilters()}>Reset</button>
		<button
			type="button"
			class="sgh-dashboard-apply-all"
			onclick={() => onApplyAll([...store.selectedIds])}
		>
			Apply All
		</button>
		<span class="sgh-dashboard-exports" role="group" aria-label="Export report">
			<button
				type="button"
				class="sgh-dashboard-export"
				data-export-format="csv"
				onclick={() => onExport('csv')}>CSV</button
			>
			<button
				type="button"
				class="sgh-dashboard-export"
				data-export-format="json"
				onclick={() => onExport('json')}>JSON</button
			>
			<button
				type="button"
				class="sgh-dashboard-export"
				data-export-format="markdown"
				onclick={() => onExport('markdown')}>Markdown</button
			>
			<button
				type="button"
				class="sgh-dashboard-export"
				data-export-format="health"
				onclick={() => onExport('health')}>Health report</button
			>
		</span>
	</div>
	{#if store.lastRepairReport}
		<div class="sgh-dashboard-batch-state">
			Last batch {store.lastRepairReport.state}: {batchCounts(store.lastRepairReport.files)}
		</div>
	{:else if store.batchProgress}
		<div class="sgh-dashboard-batch-state">
			Batch {store.batchProgress.phase}{store.batchProgress.state ? ` (${store.batchProgress.state})` : ''}
		</div>
	{/if}
	<div class="sgh-dashboard-tabs" role="tablist" aria-label="Dashboard sections" onkeydown={onTabsKeydown}>
		<button
			type="button"
			id="sgh-tab-findings"
			class="sgh-dashboard-tab"
			data-tab="findings"
			role="tab"
			aria-selected={activeTab === 'findings'}
			aria-controls="sgh-panel-findings"
			tabindex={activeTab === 'findings' ? 0 : -1}
			onclick={() => {
				activeTab = 'findings';
			}}>Findings</button
		>
		<button
			type="button"
			id="sgh-tab-analysis"
			class="sgh-dashboard-tab"
			data-tab="analysis"
			role="tab"
			aria-selected={activeTab === 'analysis'}
			aria-controls="sgh-panel-analysis"
			tabindex={activeTab === 'analysis' ? 0 : -1}
			onclick={() => {
				activeTab = 'analysis';
			}}>Analysis table</button
		>
		<button
			type="button"
			id="sgh-tab-reasoning"
			class="sgh-dashboard-tab"
			data-tab="reasoning"
			role="tab"
			aria-selected={activeTab === 'reasoning'}
			aria-controls="sgh-panel-reasoning"
			tabindex={activeTab === 'reasoning' ? 0 : -1}
			onclick={() => {
				activeTab = 'reasoning';
			}}>Reasoning</button
		>
	</div>
	{#if activeTab === 'findings'}
		<div role="tabpanel" id="sgh-panel-findings" aria-labelledby="sgh-tab-findings">
		{#if mocSuggestions.length > 0}
			<section class="sgh-dashboard-mocs" aria-label="Map of content suggestions">
				<h3 class="sgh-dashboard-mocs-title">Suggested maps of content</h3>
				<ul class="sgh-dashboard-moc-list">
					{#each mocRows as { moc, key } (key)}
						<li class="sgh-dashboard-moc-row">
							<span class="sgh-dashboard-moc-title">{moc.suggestedTitle}</span>
							<span class="sgh-dashboard-moc-meta">{moc.totalMembers} notes · {percent(moc.score)}</span>
							<span class="sgh-dashboard-moc-members">{memberPreview(moc)}</span>
							{#if onCreateMoc}
								<button
									type="button"
									class="sgh-dashboard-moc-create"
									aria-label={`Create MOC for ${moc.suggestedTitle}`}
									onclick={() => onCreateMoc?.(moc)}>Create MOC</button
								>
							{/if}
						</li>
					{/each}
				</ul>
			</section>
		{/if}
		<div
			class="sgh-dashboard-findings"
			role="list"
			tabindex="-1"
			aria-label="Findings"
			bind:this={scrollEl}
			onscroll={onListScroll}
			onkeydown={onListKeydown}
			onfocusin={() => {
				focusInside = true;
			}}
			onfocusout={onListFocusOut}
		>
			<div class="sgh-dashboard-list-spacer" style="height: {win.spacerHeight}px">
				<div class="sgh-dashboard-list-window" style="transform: translateY({win.offsetY}px)">
					{#each visibleFindings as finding (finding.id)}
						<FindingRow
							{finding}
							selected={store.selectedIds.has(finding.id)}
							focused={effectiveFocusedId === finding.id}
							{registerRow}
							onFocus={(id) => {
								focusedId = id;
								const index = filtered.findIndex((finding) => finding.id === id);
								if (index >= 0) lastFocusedIndex = index;
							}}
							{onRepair}
							{onIgnore}
							{onReasoning}
							{onGraph}
							{onShow3d}
							onToggleSelect={(id) => store.toggleSelection(id)}
						/>
					{/each}
				</div>
			</div>
		</div>
		</div>
	{:else if activeTab === 'analysis'}
		<div role="tabpanel" id="sgh-panel-analysis" aria-labelledby="sgh-tab-analysis">
			{#if analysisSource}
				<p class="sgh-analysis-methods">
					PageRank: {analysisSource.summary.pageRankMethod} · Betweenness: {analysisSource
						.summary.betweennessMethod} · Authorities: {analysisSource.summary.authorityCount}
				</p>
			{/if}
			<AnalysisTable
				metrics={analysisMetrics}
				truncatedMetrics={analysisTruncated}
				totalNotes={analysisTotalNotes}
			/>
		</div>
	{:else}
		<div role="tabpanel" id="sgh-panel-reasoning" aria-labelledby="sgh-tab-reasoning">
			<ReasoningShell
				finding={selectedFinding}
				rationale={selectedRationale}
				onReReason={onReReason === undefined ? undefined : onRereason}
			/>
		</div>
	{/if}
	{#if popupNode !== null}
		<GraphPopup
			node={popupNode}
			link={popupLink}
			onSelectLink={onSelectLink}
			onClose={closePopup}
		/>
	{/if}
</div>
