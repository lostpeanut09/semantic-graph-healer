<script lang="ts">
	import type { TopologicalMetricRecord } from '../core/detection/types';

	interface Props {
		metrics: readonly TopologicalMetricRecord[];
		truncatedMetrics: boolean;
		totalNotes: number;
	}

	let { metrics, truncatedMetrics, totalNotes }: Props = $props();

	type SortKey = 'path' | 'inDegree' | 'outDegree' | 'degree' | 'community' | 'pageRank' | 'betweenness';
	type SortDir = 'asc' | 'desc';

	const DASH = '\u2014';

	/**
	 * Upper bound on rendered table rows: sorting 10k records in memory is
	 * fine, rendering 10k DOM rows is not. Beyond the cap the table shows the
	 * first rows in the active sort order plus an explicit notice; sorting is
	 * how other records surface.
	 */
	const MAX_RENDERED_ROWS = 200;

	let sortKey = $state<SortKey>('path');
	let sortDir = $state<SortDir>('asc');

	// Code-unit comparison only - never locale-aware ordering.
	function comparePath(a: string, b: string): number {
		return a < b ? -1 : a > b ? 1 : 0;
	}

	function numericValue(record: TopologicalMetricRecord, key: SortKey): number | undefined {
		switch (key) {
			case 'inDegree':
				return record.inDegree;
			case 'outDegree':
				return record.outDegree;
			case 'degree':
				return record.degree;
			case 'community':
				return record.community ?? undefined;
			case 'pageRank':
				return record.pageRank;
			case 'betweenness':
				return record.betweenness;
			default:
				return undefined;
		}
	}

	const sorted = $derived.by(() => {
		const key = sortKey;
		const dir = sortDir;
		return [...metrics].sort((a, b) => {
			if (key === 'path') {
				const byPath = comparePath(a.path, b.path);
				return dir === 'asc' ? byPath : -byPath;
			}
			const va = numericValue(a, key);
			const vb = numericValue(b, key);
			// Absent values sort last in both directions.
			if (va === undefined && vb === undefined) return comparePath(a.path, b.path);
			if (va === undefined) return 1;
			if (vb === undefined) return -1;
			if (va !== vb) return dir === 'desc' ? vb - va : va - vb;
			return comparePath(a.path, b.path);
		});
	});

	const visibleRows = $derived(sorted.slice(0, MAX_RENDERED_ROWS));
	const capped = $derived(sorted.length > MAX_RENDERED_ROWS);

	function toggleSort(key: SortKey): void {
		if (sortKey === key) {
			sortDir = sortDir === 'asc' ? 'desc' : 'asc';
		} else {
			sortKey = key;
			sortDir = key === 'path' ? 'asc' : 'desc';
		}
	}

	function display(value: number | undefined | null): string {
		return value === undefined || value === null ? DASH : String(value);
	}
</script>

<div class="sgh-analysis-table-wrap">
	{#if truncatedMetrics}
		<p class="sgh-analysis-truncated">
			Showing {metrics.length} of {totalNotes} notes — metric list truncated.
		</p>
	{/if}
	{#if capped}
		<p class="sgh-analysis-capped">
			Showing {visibleRows.length} of {sorted.length} rows — sort a column to surface other records.
		</p>
	{/if}
	<table class="sgh-analysis-table">
		<thead>
			<tr>
				<th><button type="button" data-sort="path" aria-label="Sort by path" onclick={() => toggleSort('path')}>Path</button></th>
				<th><button type="button" data-sort="inDegree" aria-label="Sort by in-degree" onclick={() => toggleSort('inDegree')}>In-degree</button></th>
				<th><button type="button" data-sort="outDegree" aria-label="Sort by out-degree" onclick={() => toggleSort('outDegree')}>Out-degree</button></th>
				<th><button type="button" data-sort="degree" aria-label="Sort by degree" onclick={() => toggleSort('degree')}>Degree</button></th>
				<th><button type="button" data-sort="community" aria-label="Sort by community" onclick={() => toggleSort('community')}>Community</button></th>
				<th><button type="button" data-sort="pageRank" aria-label="Sort by page rank" onclick={() => toggleSort('pageRank')}>PageRank</button></th>
				<th><button type="button" data-sort="betweenness" aria-label="Sort by betweenness" onclick={() => toggleSort('betweenness')}>Betweenness</button></th>
			</tr>
		</thead>
		<tbody>
			{#if sorted.length === 0}
				<tr><td class="sgh-analysis-empty" colspan="7">No metric rows available.</td></tr>
			{:else}
				{#each visibleRows as record (record.path)}
					<tr class="sgh-analysis-row">
						<td data-field="path">{record.path}</td>
						<td data-field="inDegree">{display(record.inDegree)}</td>
						<td data-field="outDegree">{display(record.outDegree)}</td>
						<td data-field="degree">{display(record.degree)}</td>
						<td data-field="community">{display(record.community)}</td>
						<td data-field="pageRank">{display(record.pageRank)}</td>
						<td data-field="betweenness">{display(record.betweenness)}</td>
					</tr>
				{/each}
			{/if}
		</tbody>
	</table>
</div>
