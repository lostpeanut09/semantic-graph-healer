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

/**
 * One frontmatter link rewritten in place: the unique `[[from]]` token under
 * `key` becomes `[[to]]` - a minimal text splice, never a YAML re-serialization.
 * A retarget is a removal and an insert in one descriptor, so a plan never
 * touches the same file twice.
 */
export const frontmatterLinkEditStepSchema = z.object({
	kind: z.literal('frontmatter-link-edit'),
	file: z.string(),
	key: z.string(),
	from: z.string(),
	to: z.string(),
});

/** One frontmatter link inserted under a key, without rewriting the rest of the block. */
export const frontmatterLinkInsertStepSchema = z.object({
	kind: z.literal('frontmatter-link-insert'),
	file: z.string(),
	key: z.string(),
	linktext: z.string(),
});

/** One authored body link rewritten in place, preserving its subpath and alias. */
export const bodyLinkEditStepSchema = z.object({
	kind: z.literal('body-link-edit'),
	file: z.string(),
	from: z.string(),
	to: z.string(),
});

/**
 * One frontmatter value rewritten in place inside its key's value region: the
 * unique `from` token becomes `to`, every other byte survives. When `to` is
 * already present under the key, the executor removes the loser item instead of
 * duplicating the winner.
 */
export const frontmatterValueRewriteStepSchema = z.object({
	kind: z.literal('frontmatter-value-rewrite'),
	file: z.string(),
	key: z.string(),
	from: z.string(),
	to: z.string(),
	/** The semantic pre-state predicate the executor checks inside the write callback. */
	predicate: z.literal('frontmatter-value-holds-from'),
});

/** One frontmatter link removed from a key: its list item line, or the whole scalar key line. */
export const frontmatterLinkRemoveStepSchema = z.object({
	kind: z.literal('frontmatter-link-remove'),
	file: z.string(),
	key: z.string(),
	linktext: z.string(),
	predicate: z.literal('frontmatter-key-holds-token'),
});

/** One authored body link removed in place. */
export const bodyLinkRemoveStepSchema = z.object({
	kind: z.literal('body-link-remove'),
	file: z.string(),
	linktext: z.string(),
	predicate: z.literal('body-holds-token'),
});

/**
 * One brand-new file created with authored `content`. The target must not
 * exist: the executor re-checks inside the write queue and refuses rather
 * than overwriting, and undo deletes the file only while it still holds
 * exactly this content.
 */
export const createFileStepSchema = z.object({
	kind: z.literal('create-file'),
	file: z.string(),
	content: z.string(),
});

/** One frontmatter tag inserted under `tags` by byte splice, never YAML reserialization. */
export const frontmatterTagInsertStepSchema = z.object({
	kind: z.literal('frontmatter-tag-insert'),
	file: z.string(),
	tag: z.string(),
});

/** Discriminated union so a later repair kind extends it without touching the executor. */
export const repairStepSchema = z.discriminatedUnion('kind', [
	appendLinkStepSchema,
	frontmatterLinkEditStepSchema,
	frontmatterLinkInsertStepSchema,
	bodyLinkEditStepSchema,
	frontmatterValueRewriteStepSchema,
	frontmatterLinkRemoveStepSchema,
	bodyLinkRemoveStepSchema,
	createFileStepSchema,
	frontmatterTagInsertStepSchema,
]);

/** One validated append-link step. */
export type AppendLinkStep = z.infer<typeof appendLinkStepSchema>;

/** Any validated repair step; the union grows with each repair kind. */
export type RepairStep = z.infer<typeof repairStepSchema>;

/** Why a plan exists: the suggestion it came from, and optionally the finding. */
export const repairReasonSchema = z.object({
	suggestionKind: z.string(),
	findingId: z.optional(z.string()),
	/**
	 * How the planner interpreted the suggestion when more than one reading is
	 * possible: `chain-rewrite`, `add-only`, `replace-direct` or `skip-duplicate`.
	 * The decision is data on the plan, never a silent narrowing.
	 */
	interpretation: z.optional(z.string()),
	/** True when the plan changes or removes user content; the service confirms it. */
	destructive: z.optional(z.boolean()),
	/** The candidate explanations the choice was based on, winner first. */
	explanations: z.optional(z.array(z.string())),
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

let idCounter = 0;

/**
 * Stable-shape unique id for a plan or batch. The wall clock makes ids unique
 * across sessions (a module counter alone resets on every load and would let a
 * later plan overwrite an earlier journal record); the counter disambiguates
 * two ids minted in the same millisecond.
 */
export function nextRepairId(prefix: 'plan' | 'batch'): string {
	idCounter += 1;
	return `${prefix}-${Date.now().toString(36)}-${idCounter.toString(36)}`;
}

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

/**
 * One file's full pre-image and intended post-image, fingerprinted for honesty checks.
 * `created` marks a file the batch itself created (no pre-image: `before` is
 * the empty string); it is additive and v1-compatible - records written before
 * the marker existed parse with it absent, meaning false.
 */
export const mementoFileSchema = z.object({
	path: z.string(),
	before: z.string(),
	after: z.string(),
	beforeHash: z.string(),
	afterHash: z.string(),
	created: z.optional(z.boolean()),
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
export function mementoFileFor(
	path: string,
	before: string,
	after: string,
	options?: { readonly created?: boolean },
): MementoFile {
	const hashes = { beforeHash: fnv1aHex(before), afterHash: fnv1aHex(after) };
	return options?.created === true
		? { path, before, after, ...hashes, created: true }
		: { path, before, after, ...hashes };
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
	| 'not-found'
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
	| { kind: 'pre_state_mismatch'; path: string; message: string; report?: BatchReport }
	| { kind: 'not_found'; path: string; message: string; report?: BatchReport }
	| { kind: 'already_undone'; batchId: string; message: string }
	| { kind: 'confirmation_required'; planId: string; message?: string }
	| { kind: 'conflict'; batchId: string; report: BatchReport; message: string }
	| { kind: 'not_applied'; batchId: string; message: string }
	| { kind: 'partial'; batchId: string; report: BatchReport; message: string }
	/**
	 * The vault change succeeded but the journal could not record it. `report`
	 * carries the true batch outcome, so a caller never reports a false failure.
	 */
	| { kind: 'journal'; batchId: string; report: BatchReport; message: string }
	| { kind: 'writer_busy'; message: string }
	| { kind: 'no_reciprocal_chain'; path: string; message: string }
	| { kind: 'unparseable_frontmatter'; path: string; message: string }
	| { kind: 'ambiguous_link'; path: string; message: string }
	| { kind: 'unsafe_link_text'; path: string; message: string }
	| { kind: 'vault'; path?: string; message: string; report?: BatchReport };

// ---------------------------------------------------------------------------
// Ports
// ---------------------------------------------------------------------------

/** The only file identity a repair needs; a `TFile` satisfies it structurally. */
export interface RepairFileRef {
	readonly path: string;
}

/**
 * The vault as the executor sees it. `process` is the write primitive for
 * existing files: atomic read-modify-write where throwing inside the callback
 * aborts the write. `create` and `deleteFile` exist only for files a repair
 * batch itself creates (and therefore must be able to delete on undo); both
 * still run exclusively inside the executor's write queue.
 */
export interface RepairVault {
	getFile(path: string): RepairFileRef | null;
	read(path: string): Promise<string>;
	process(path: string, fn: (data: string) => string): Promise<string>;
	/** Creates a new file; rejects when the path already exists - never overwrites. */
	create(path: string, data: string): Promise<RepairFileRef>;
	/** Deletes the file at `path`; rejects when it does not exist. */
	deleteFile(path: string): Promise<void>;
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

/** What the post-write parse oracle concluded for one written file. */
export type PostWriteVerdict = 'ok' | 'unverified' | 'parse-failure';

/**
 * The semantic oracle consulted after every forward write and before the batch
 * is marked applied: a positive parse failure rolls the batch back, a timeout
 * (`unverified`) is logged and never rolls back, because absence of evidence is
 * not evidence of corruption.
 */
export interface PostWriteOracle {
	verify(path: string, content: string, step: RepairStep): Promise<PostWriteVerdict>;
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
