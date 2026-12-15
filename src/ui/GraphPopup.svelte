<script lang="ts">
	import type { GraphLinkDetail, GraphNodeDetail } from './graphDetail';

	interface Props {
		node: GraphNodeDetail;
		link: GraphLinkDetail | null;
		onSelectLink: (link: GraphLinkDetail) => void;
		onClose: () => void;
	}

	let { node, link, onSelectLink, onClose }: Props = $props();

	const DASH = '\u2014';

	let rootEl: HTMLElement | null = $state(null);
	let closed = false;

	// Move focus into the dialog so Escape is reachable by keyboard.
	$effect(() => {
		rootEl?.focus({ preventScroll: true });
	});

	function close(): void {
		if (closed) return;
		closed = true;
		onClose();
	}

	function onKeydown(event: KeyboardEvent): void {
		if (event.key === 'Escape') {
			event.preventDefault();
			close();
		}
	}

	function display(value: number | undefined | null): string {
		return value === undefined || value === null ? DASH : String(value);
	}

	// Confidence is always percent text, never color-only.
	function percent(value: number): string {
		return `${Math.round(value * 100)}%`;
	}
</script>

<div
	class="sgh-graph-popup"
	role="dialog"
	aria-label="Graph detail"
	tabindex="-1"
	bind:this={rootEl}
	onkeydown={onKeydown}
>
	<button
		type="button"
		class="sgh-graph-popup-close"
		aria-label="Close graph popup"
		onclick={() => close()}>Close</button
	>
	<div class="sgh-graph-popup-node">
		<div class="sgh-graph-popup-path" data-field="path">{node.path}</div>
		<div>Community: <span data-field="community">{display(node.community)}</span></div>
		<div>In-degree: <span data-field="inDegree">{display(node.inDegree)}</span></div>
		<div>Out-degree: <span data-field="outDegree">{display(node.outDegree)}</span></div>
		<div>Degree: <span data-field="degree">{display(node.degree)}</span></div>
		<div>PageRank: <span data-field="pageRank">{display(node.pageRank)}</span></div>
		<div>Betweenness: <span data-field="betweenness">{display(node.betweenness)}</span></div>
	</div>
	{#if node.topLinks.length > 0}
		<div class="sgh-graph-popup-links">
			{#each node.topLinks as topLink (topLink.source + topLink.target + topLink.kind + topLink.explanation)}
				<button
					type="button"
					class="sgh-graph-popup-link"
					aria-label="Show link detail"
					onclick={() => onSelectLink(topLink)}>{topLink.target}</button
				>
			{/each}
		</div>
	{/if}
	{#if link !== null}
		<div class="sgh-graph-popup-link-card">
			<div>Source: <span data-field="link-source">{link.source}</span></div>
			<div>Target: <span data-field="link-target">{link.target}</span></div>
			<div>Kind: <span data-field="link-kind">{link.kind}</span></div>
			<div>Confidence: <span data-field="link-confidence">{percent(link.confidence)}</span></div>
			<p class="sgh-graph-popup-link-explanation">{link.explanation}</p>
		</div>
	{/if}
</div>
