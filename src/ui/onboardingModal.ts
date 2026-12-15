import { Modal, type App } from 'obsidian';
import { mount, unmount } from 'svelte';
import Onboarding from './Onboarding.svelte';
import type { SettingsProfilePreset } from '../settings';

/** One dependency row the wizard renders verbatim from the capability matrix. */
export interface OnboardingCapabilityRecord {
	readonly id: string;
	readonly state: string;
	readonly name: string;
	readonly featureLabel: string;
}

/** The injected data the wizard renders; it never re-probes dependencies itself. */
export interface OnboardingData {
	readonly records: readonly OnboardingCapabilityRecord[];
	readonly missingLabels: readonly string[];
	readonly initialProfile: string;
	readonly exportFolder: string;
}

/** The payload a finished wizard carries to the persistence seam. */
export interface OnboardingFinishPayload {
	readonly profile: SettingsProfilePreset | 'custom';
	readonly exportFolder: string;
}

/** The wizard outcome: a finished payload, or a plain skip with no payload. */
export type OnboardingDecision =
	| {
			readonly decision: 'finished';
			readonly profile: SettingsProfilePreset | 'custom';
			readonly exportFolder: string;
	  }
	| { readonly decision: 'skipped' };

/** The persistence surface the finished/skipped decision writes through. */
export interface OnboardingPersistDeps {
	/**
	 * One atomic finish save: preset (or custom identity), export folder, and
	 * - when `markCompleted` - the completion flag land together or not at all.
	 */
	finish(
		profile: SettingsProfilePreset | 'custom',
		exportFolder: string,
		markCompleted: boolean,
	): Promise<void>;
	completeOnboarding(): Promise<void>;
}

/**
 * Persists a wizard decision: a finish is the single atomic `finish` save
 * (completion included exactly on a first run); a skip persists completion
 * only (first run) and touches nothing else. A manual re-open is not a first
 * run: a finished close still applies profile and folder atomically without
 * the completion flag, a skipped close writes nothing.
 */
export async function persistOnboardingDecision(
	decision: OnboardingDecision,
	deps: OnboardingPersistDeps,
	firstRun: boolean,
): Promise<void> {
	if (decision.decision === 'finished') {
		await deps.finish(decision.profile, decision.exportFolder, firstRun);
		return;
	}
	if (firstRun) await deps.completeOnboarding();
}

/** The injected seams of the first-run gate: read the flag, open, persist, report. */
export interface FirstRunOnboardingDeps {
	onboardingCompleted: boolean;
	open(): Promise<OnboardingDecision>;
	persist(decision: OnboardingDecision): Promise<void>;
	onError(error: unknown): void;
}

/**
 * The layout-ready first-run gate: opens the wizard only while the persisted
 * completion flag is false, persists the settled decision, and reports any
 * failure through `onError` instead of throwing - a wizard failure must never
 * block plugin load (T-09-12).
 */
export async function runFirstRunOnboarding(deps: FirstRunOnboardingDeps): Promise<void> {
	if (deps.onboardingCompleted) return;
	try {
		const decision = await deps.open();
		await deps.persist(decision);
	} catch (error) {
		deps.onError(error);
	}
}

/**
 * Modal host for the onboarding wizard: mounts the Svelte wizard once into
 * `contentEl` over injected data, focuses the primary action, and settles the
 * decision promise exactly once - the finished payload on Finish, the skipped
 * decision on Skip or on close (Esc/backdrop). It performs no persistence
 * itself; the caller persists the settled decision through
 * {@link persistOnboardingDecision}.
 */
export class OnboardingModal extends Modal {
	private component: ReturnType<typeof mount> | null = null;
	private answer: Promise<OnboardingDecision> | null = null;
	private settle: ((decision: OnboardingDecision) => void) | null = null;
	private settled = false;

	/** Stores the injected wizard data for the single mount on open. */
	constructor(
		app: App,
		private readonly data: OnboardingData,
	) {
		super(app);
	}

	/**
	 * Opens the wizard and resolves with its decision exactly once. One-shot:
	 * a second call returns the same promise instead of reopening.
	 */
	openOnboarding(): Promise<OnboardingDecision> {
		if (this.answer) return this.answer;
		const answer = new Promise<OnboardingDecision>((resolve) => {
			this.settle = resolve;
		});
		this.answer = answer;
		this.open();
		return answer;
	}

	override onOpen(): void {
		this.contentEl.empty();
		if (this.component !== null) return;
		this.component = mount(Onboarding, {
			target: this.contentEl,
			props: {
				records: this.data.records,
				missingLabels: this.data.missingLabels,
				initialProfile: this.data.initialProfile,
				exportFolder: this.data.exportFolder,
				onFinish: (payload: OnboardingFinishPayload) => {
					this.decide({
						decision: 'finished',
						profile: payload.profile,
						exportFolder: payload.exportFolder,
					});
				},
				onSkip: () => {
					this.decide({ decision: 'skipped' });
				},
			},
		});
		this.contentEl.querySelector<HTMLElement>('.sgh-onboarding-primary')?.focus();
	}

	override onClose(): void {
		this.settleWith({ decision: 'skipped' });
		if (this.component !== null) {
			const component = this.component;
			this.component = null;
			void unmount(component).catch(() => undefined);
		}
		this.contentEl.empty();
	}

	/** A button decided: settle and hide, so the caller continues exactly once. */
	private decide(decision: OnboardingDecision): void {
		this.settleWith(decision);
		this.close();
	}

	/** Resolves the promise at most once; a later onClose is a no-op. */
	private settleWith(decision: OnboardingDecision): void {
		if (this.settled) return;
		this.settled = true;
		const settle = this.settle;
		this.settle = null;
		settle?.(decision);
	}
}
