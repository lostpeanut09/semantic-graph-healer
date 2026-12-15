<script lang="ts">
	import type { Finding } from '../core/detection/types';

	interface Props {
		finding: Finding;
		selected: boolean;
		onRepair: (finding: Finding) => void;
		onIgnore: (finding: Finding) => void;
		onToggleSelect: (id: string) => void;
	}

	let { finding, selected, onRepair, onIgnore, onToggleSelect }: Props = $props();

	// Confidence is always text (never color-only): the number a user reads.
	function percent(value: number): string {
		return `${Math.round(value * 100)}%`;
	}
</script>

<div class="sgh-finding-row" data-finding-id={finding.id}>
	<input
		type="checkbox"
		class="sgh-finding-select"
		aria-label="Select finding for apply all"
		checked={selected}
		onchange={() => onToggleSelect(finding.id)}
	/>
	<span class="sgh-finding-kind">{finding.kind}</span>
	<span class="sgh-finding-confidence">{percent(finding.confidence)}</span>
	<span class="sgh-finding-notes" title={finding.notes.join(', ')}>{finding.notes.join(', ')}</span>
	<span class="sgh-finding-explanation" title={finding.explanation}>{finding.explanation}</span>
	<button type="button" class="sgh-finding-repair" onclick={() => onRepair(finding)}>Repair</button>
	<button type="button" class="sgh-finding-ignore" onclick={() => onIgnore(finding)}>Ignore</button>
</div>
