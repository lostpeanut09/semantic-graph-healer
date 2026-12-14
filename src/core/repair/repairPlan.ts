/**
 * The repair write-path contract: the one canonical plan and memento schemas, the
 * typed error union and the ports the executor drives.
 *
 * Plans and mementos are internal data, so the schemas parse without catch defaults:
 * a malformed record is a programming error and must fail loudly, never be silently
 * repaired. Nothing here imports `obsidian` - the vault is reached through the
 * structural `RepairVault` port, so the memento schema stays usable off the DOM.
 */
import * as z from 'zod/mini';
import type { Suggestion } from '../detection/types';
import { err, type Result } from '../../model/errors';
import { fnv1aHex } from '../../model/hash';

// ---------------------------------------------------------------------------
// Plan
// ---------------------------------------------------------------------------

/** One append of a managed link line; the only step kind this plan ships. */
export const appendLinkStepSchema = z.object({
	kind: z.literal('append-link'),
	file: z.string(),
	linktext: z.string(),
});

/** Discriminated union so a later repair kind extends it without touching the executor. */
export const repairStepSchema = z.discriminatedUnion('kind', [appendLinkStepSchema]);

/** One validated append-link step. */
export type AppendLinkStep = z.infer<typeof appendLinkStepSchema>;

/** Any validated repair step; the union grows with each repair kind. */
export type RepairStep = z.infer<typeof repairStepSchema>;

/** Why a plan exists: the suggestion it came from, and optionally the finding. */
export const repairReasonSchema = z.object({
	suggestionKind: z.string(),
	findingId: z.optional(z.string()),
});

/** Validated reason for a plan or memento. */
export type RepairReason = z.infer<typeof repairReasonSchema>;

/** A validated write plan: every step is internal data, never user text. */
export const repairPlanSchema = z.object({
	id: z.string(),
	batchId: z.string(),
	reason: repairReasonSchema,
	steps: z.array(repairStepSchema),
});

/** A validated repair plan. */
export type RepairPlan = z.infer<typeof repairPlanSchema>;

// ---------------------------------------------------------------------------
// Memento - the ONE canonical journal record, imported by every later store
// ---------------------------------------------------------------------------

/** Per-record guard in addition to the database's own meta store version. */
export const MEMENTO_SCHEMA_VERSION = 1;

/** The batch state machine; `applied` is only ever set after every file verified. */
export const MEMENTO_STATES = ['prepared', 'applied', 'undone', 'rolled-back', 'partial'] as const;

/** Schema of the batch state machine. */
export const mementoStateSchema = z.enum(MEMENTO_STATES);

/** One legal batch state. */
export type MementoState = z.infer<typeof mementoStateSchema>;

/** One file's full pre-image and intended post-image, fingerprinted for honesty checks. */
export const mementoFileSchema = z.object({
	path: z.string(),
	before: z.string(),
	after: z.string(),
	beforeHash: z.string(),
	afterHash: z.string(),
});

/** One file's journal entry. */
export type MementoFile = z.infer<typeof mementoFileSchema>;

/** A whole batch as one record: one put keeps every state transition atomic. */
export const mementoBatchSchema = z.object({
	batchId: z.string(),
	schemaVersion: z.number(),
	createdAt: z.number(),
	lastAccessedAt: z.number(),
	state: mementoStateSchema,
	reason: repairReasonSchema,
	files: z.array(mementoFileSchema),
	lastError: z.optional(z.string()),
});

/** One whole batch as persisted: pre-images, post-images and the state machine. */
export type MementoBatch = z.infer<typeof mementoBatchSchema>;

/** Builds a journal file entry, hashing exactly as the store will re-verify it. */
export function mementoFileFor(path: string, before: string, after: string): MementoFile {
	return { path, before, after, beforeHash: fnv1aHex(before), afterHash: fnv1aHex(after) };
}

// ---------------------------------------------------------------------------
// Reports
// ---------------------------------------------------------------------------

/** What happened to one file, exactly one of these per file per batch. */
export type FileOutcome =
	| 'written'
	| 'restored'
	| 'already-restored'
	| 'rolled-back'
	| 'conflict'
	| 'pre-state-mismatch'
	| 'not-written';

/** One file's outcome in a batch report. */
export interface FileReport {
	readonly path: string;
	readonly outcome: FileOutcome;
	readonly message?: string;
}

/** The per-file truth of a batch; `state` is derived from the outcomes, never assumed. */
export interface BatchReport {
	readonly batchId: string;
	readonly planId?: string;
	readonly state: MementoState;
	readonly files: readonly FileReport[];
	readonly message?: string;
}

/** Undo reports the same per-file truth; a second undo explains itself. */
export type UndoReport = BatchReport;

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/**
 * Every failure of the repair write path, as serializable tagged data (D-03).
 * `unknown_suggestion` also covers a malformed payload of a known kind: the
 * planner cannot turn it into a plan, and nothing is ever thrown for bad input.
 */
export type RepairError =
	| { kind: 'unknown_suggestion'; suggestionKind: string; message?: string }
	| { kind: 'pre_state_mismatch'; path: string; message: string }
	| { kind: 'already_undone'; batchId: string; message: string }
	| { kind: 'confirmation_required'; planId: string; message?: string }
	| { kind: 'conflict'; batchId: string; report: BatchReport; message: string }
	| { kind: 'not_applied'; batchId: string; message: string }
	| { kind: 'partial'; batchId: string; report: BatchReport; message: string }
	| { kind: 'writer_busy'; message: string }
	| { kind: 'vault'; path?: string; message: string };

// ---------------------------------------------------------------------------
// Ports
// ---------------------------------------------------------------------------

/** The only file identity a repair needs; a `TFile` satisfies it structurally. */
export interface RepairFileRef {
	readonly path: string;
}

/**
 * The vault as the executor sees it. `process` is the only write primitive:
 * atomic read-modify-write where throwing inside the callback aborts the write.
 */
export interface RepairVault {
	getFile(path: string): RepairFileRef | null;
	read(path: string): Promise<string>;
	process(path: string, fn: (data: string) => string): Promise<string>;
}

/**
 * The write-ahead journal port. The durable IndexedDB store implements it in a
 * later plan; the executor only ever sees this interface.
 */
export interface MementoPort {
	prepare(batch: MementoBatch): Promise<void>;
	markApplied(batchId: string): Promise<void>;
	markUndone(batchId: string): Promise<void>;
	markRolledBack(batchId: string, report: BatchReport): Promise<void>;
	markPartial(batchId: string, report: BatchReport): Promise<void>;
	/** Every batch still in `prepared`; the caller with vault access classifies them. */
	scanPrepared(): Promise<readonly MementoBatch[]>;
	load(batchId: string): Promise<MementoBatch | null>;
}

/** One batch's outcome for the user-facing history. */
export interface HistoryEntry {
	readonly batchId: string;
	readonly planId?: string;
	readonly state: MementoState;
	readonly at: number;
	readonly reason: RepairReason;
	readonly files: readonly FileReport[];
	readonly message?: string;
}

/** Session history; the dashboard renders it in a later phase. */
export interface HistoryPort {
	record(entry: HistoryEntry): void;
	list(): readonly HistoryEntry[];
}

// ---------------------------------------------------------------------------
// Managed lines - the only shape a repair appends
// ---------------------------------------------------------------------------

/** Marks a line this plugin inserted, so a later repair can recognise its own output. */
export const MANAGED_LINK_MARKER = '%% sgh:repair %%';

/** The managed line for one link text, marker included. */
export function managedLinkLine(linktext: string): string {
	return `${MANAGED_LINK_MARKER} [[${linktext}]]`;
}

/** Appends the managed line, keeping exactly one trailing newline. */
export function appendManagedLink(content: string, linktext: string): string {
	const line = managedLinkLine(linktext);
	const separator = content.length === 0 || content.endsWith('\n') ? '' : '\n';
	return `${content}${separator}${line}\n`;
}

// ---------------------------------------------------------------------------
// Planning
// ---------------------------------------------------------------------------

/** The only payload this planner trusts, validated at the detection boundary. */
const addReciprocalPayloadSchema = z.object({ from: z.string(), to: z.string() });

/** Link text for a vault path: `notes/B.md` -> `notes/B` (the form Obsidian resolves). */
export function linktextForPath(path: string): string {
	const normalized = path.replace(/^\.\//, '');
	return normalized.endsWith('.md') ? normalized.slice(0, -'.md'.length) : normalized;
}

let idCounter = 0;

/** Stable-shape unique id; injectable in tests through {@link PlanIds}. */
export function nextRepairId(prefix: 'plan' | 'batch'): string {
	idCounter += 1;
	return `${prefix}-${Date.now().toString(36)}-${idCounter.toString(36)}`;
}

/** Injectable ids for deterministic tests; production callers omit them. */
export interface PlanIds {
	readonly id?: string;
	readonly batchId?: string;
}

/**
 * Maps one detection suggestion to a validated plan. Unknown kinds and malformed
 * payloads are typed rejections, never a throw and never a silently empty plan.
 */
export function planForSuggestion(
	suggestion: Suggestion,
	ids: PlanIds = {},
): Result<RepairPlan, RepairError> {
	if (suggestion.kind !== 'add-reciprocal') {
		return err({ kind: 'unknown_suggestion', suggestionKind: suggestion.kind });
	}
	const payload = addReciprocalPayloadSchema.safeParse(suggestion.payload);
	if (!payload.success) {
		return err({
			kind: 'unknown_suggestion',
			suggestionKind: suggestion.kind,
			message: 'the add-reciprocal payload does not carry string from/to paths',
		});
	}
	const plan: RepairPlan = {
		id: ids.id ?? nextRepairId('plan'),
		batchId: ids.batchId ?? nextRepairId('batch'),
		reason: { suggestionKind: suggestion.kind },
		steps: [
			{
				kind: 'append-link',
				file: payload.data.from,
				linktext: linktextForPath(payload.data.to),
			},
		],
	};
	return { ok: true, value: repairPlanSchema.parse(plan) };
}
