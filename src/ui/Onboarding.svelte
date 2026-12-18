<script lang="ts">
	import type { SettingsProfilePreset } from '../settings';
	import type { OnboardingCapabilityRecord, OnboardingFinishPayload } from './onboardingModal';

	interface Props {
		records: readonly OnboardingCapabilityRecord[];
		missingLabels: readonly string[];
		initialProfile: string;
		exportFolder: string;
		onFinish: (payload: OnboardingFinishPayload) => void;
		onSkip: () => void;
	}

	let { records, missingLabels, initialProfile, exportFolder, onFinish, onSkip }: Props = $props();

	const PROFILE_OPTIONS: readonly { id: SettingsProfilePreset; label: string }[] = [
		{ id: 'balanced', label: 'Balanced' },
		{ id: 'privacy', label: 'Privacy' },
		{ id: 'performance', label: 'Performance' },
	];
	const STEP_TITLES: readonly string[] = [
		'Welcome',
		'Profile choice',
		'Optional dependencies',
		'Export folder',
		'Finish',
	];
	const DEFAULT_FOLDER = 'Semantic Graph Healer/exports';
	// States come from the capability matrix verbatim; the wizard shows them as words.
	const STATE_LABELS: Record<string, string> = {
		missing: 'not installed',
		installed: 'installed',
		enabled: 'enabled',
		'api-ready': 'ready',
	};

	function stateLabel(state: string): string {
		return STATE_LABELS[state] ?? state;
	}

	// A persisted 'custom' active profile is shown honestly as its own
	// preselected choice: an unedited Finish then carries the custom identity
	// (no preset leaves overwritten), never a silent fallback to balanced.
	type ProfileChoice = SettingsProfilePreset | 'custom';
	const isCustom = initialProfile === 'custom';

	function initialChoice(): ProfileChoice {
		if (isCustom) return 'custom';
		return PROFILE_OPTIONS.some((option) => option.id === initialProfile)
			? (initialProfile as SettingsProfilePreset)
			: 'balanced';
	}

	let step = $state(0);
	// svelte-ignore state_referenced_locally -- one-shot wizard: props are fixed at mount, so seeding local state from them is intended.
	let chosenProfile = $state<ProfileChoice>(initialChoice());
	// svelte-ignore state_referenced_locally -- one-shot wizard: props are fixed at mount, so seeding local state from them is intended.
	let folder = $state(exportFolder.trim() ? exportFolder : DEFAULT_FOLDER);
	let done = false;

	function next(): void {
		if (step < STEP_TITLES.length - 1) step += 1;
	}

	function back(): void {
		if (step > 0) step -= 1;
	}

	function finish(): void {
		if (done) return;
		done = true;
		onFinish({ profile: chosenProfile, exportFolder: folder });
	}

	function skip(): void {
		if (done) return;
		done = true;
		onSkip();
	}
</script>

<div class="sgh-onboarding">
	<h2 class="sgh-onboarding-step-title">{STEP_TITLES[step] ?? 'Welcome'}</h2>

	{#if step === 0}
		<p class="sgh-onboarding-welcome">
			Welcome to Semantic Graph Healer. It diagnoses structural problems in your knowledge
			graph and suggests safe repairs. The next steps check optional dependencies and let you
			choose a starting profile and export folder.
		</p>
	{:else if step === 1}
		<div class="sgh-onboarding-profiles">
			{#if isCustom}
				<label class="sgh-onboarding-profile-option">
					<input
						type="radio"
						name="onboarding-profile"
						value="custom"
						checked={chosenProfile === 'custom'}
						onchange={() => {
							chosenProfile = 'custom';
						}}
					/>
					Custom (current)
				</label>
			{/if}
			{#each PROFILE_OPTIONS as option}
				<label class="sgh-onboarding-profile-option">
					<input
						type="radio"
						name="onboarding-profile"
						value={option.id}
						checked={chosenProfile === option.id}
						onchange={() => {
							chosenProfile = option.id;
						}}
					/>
					{option.label}
				</label>
			{/each}
		</div>
	{:else if step === 2}
		<div class="sgh-onboarding-dependencies">
			{#each records as record}
				<div class="sgh-onboarding-dependency">
					<span class="sgh-onboarding-dependency-name">{record.name}</span>
					<span class="sgh-onboarding-dependency-state">{stateLabel(record.state)}</span>
					<span class="sgh-onboarding-dependency-feature">{record.featureLabel}</span>
				</div>
			{/each}
			{#each missingLabels as label}
				<div class="sgh-onboarding-missing">{label}</div>
			{/each}
			<p class="sgh-onboarding-dependencies-note">
				Missing optional dependencies never block the core features.
			</p>
		</div>
	{:else if step === 3}
		<label class="sgh-onboarding-export-folder">
			Export folder
			<input
				type="text"
				class="sgh-onboarding-export-folder-input"
				aria-label="Export folder"
				bind:value={folder}
			/>
			<span class="sgh-onboarding-export-folder-hint">
				Vault-relative folder where exported CSV, JSON, Markdown and health reports are
				written. Defaults to {DEFAULT_FOLDER}.
			</span>
		</label>
	{:else}
		<div class="sgh-onboarding-summary">
			<div>Profile: <span class="sgh-onboarding-summary-profile">{chosenProfile}</span></div>
			<div>Export folder: <span class="sgh-onboarding-summary-folder">{folder}</span></div>
		</div>
	{/if}

	<div class="sgh-onboarding-actions">
		<button type="button" class="sgh-onboarding-skip" onclick={skip}>Skip</button>
		<button type="button" class="sgh-onboarding-back" disabled={step === 0} onclick={back}>Back</button>
		{#if step < STEP_TITLES.length - 1}
			<button type="button" class="sgh-onboarding-primary" onclick={next}>Next</button>
		{:else}
			<button type="button" class="sgh-onboarding-primary" onclick={finish}>Finish</button>
		{/if}
	</div>
</div>
