/**
 * create-moc planner (REP-10): one Phase 06 cluster payload becomes one
 * `create-file` step through the Phase 08 write-queue path. The payload title
 * is consumed VERBATIM - the shipped Phase 06 prefix form `MOC - <folder>`
 * (moc.ts) wins over the autonomous ` (MOC)` suffix wording in 08-CONTEXT
 * (OQ-1 pinned by that discrepancy). Collisions are unique-ified case-folded
 * at plan time; the executor's inside-queue existence re-check plus
 * `vault.create` never-overwrite semantics remain the race-proof backstop, so
 * this planner can never overwrite an existing note (T-08-09).
 */
import * as z from 'zod/mini';
import { err, type Result } from '../../model/errors';
import type { Suggestion } from '../detection/types';
import { nextRepairId, repairPlanSchema, type RepairError, type RepairPlan } from './repairPlan';

/** Everything the create-moc planner needs beyond the suggestion; all injected. */
export interface MocPlannerDeps {
	/**
	 * Existence probe for unique-ify: true when a vault file already sits at
	 * the candidate path. The planner probes both the authored casing and its
	 * case-fold, so an exact-case provider and a case-folded provider both
	 * honour the Windows-collision rule (P8-10). Absent = assume free; the
	 * executor still refuses typed-conflict rather than overwriting.
	 */
	readonly exists?: (path: string) => boolean;
	/** Link text for a member path; injected by the registry wrapper (mirrors planner.ts). */
	readonly linktextForPath?: (path: string) => string;
	/** Ids forwarded from planForSuggestion; production callers omit them. */
	readonly ids?: { readonly id?: string; readonly batchId?: string };
}

/** The only payload the create-moc planner trusts: the Phase 06 MocSuggestion shape. */
const createMocPayloadSchema = z.object({
	community: z.number(),
	title: z.string(),
	members: z.array(z.string()),
});

/** Link text for a vault path when no helper is injected: `notes/B.md` -> `notes/B`. */
function defaultLinktextForPath(path: string): string {
	const normalized = path.replace(/^\.\//, '');
	return normalized.endsWith('.md') ? normalized.slice(0, -'.md'.length) : normalized;
}

/** True when the probe reports the path taken under either casing the planner checks. */
function pathTaken(path: string, exists: ((path: string) => boolean) | undefined): boolean {
	if (exists === undefined) return false;
	return exists(path) || exists(path.toLowerCase());
}

/** The file path for one unique-ify round: `<stem>.md`, then `<stem> (2).md`, `(3)`... */
function candidatePath(stem: string, round: number): string {
	return round === 0 ? `${stem}.md` : `${stem} (${round + 1}).md`;
}

/**
 * Plans the MOC creation. Deterministic content: `# <title>` (verbatim)
 * followed by one `- [[member]]` line per payload member, in payload
 * (HTR-ranked) order, with a trailing newline. The file sits at the vault
 * root unless the title itself carries a folder path. No tags are written:
 * upward propagation is out of scope for this kind.
 */
export function planCreateMoc(
	suggestion: Suggestion,
	deps: MocPlannerDeps = {},
): Result<RepairPlan, RepairError> {
	const refuse = (message: string): Result<RepairPlan, RepairError> =>
		err({ kind: 'unknown_suggestion', suggestionKind: suggestion.kind, message });
	const payload = createMocPayloadSchema.safeParse(suggestion.payload);
	if (!payload.success) {
		return refuse('the create-moc payload does not carry community/title/members');
	}
	const { community, title, members } = payload.data;
	if (title.trim().length === 0) {
		return refuse('the create-moc payload title is empty');
	}
	if (members.some((member) => member.trim().length === 0)) {
		return refuse('the create-moc payload members must all be non-empty paths');
	}

	// Title verbatim (OQ-1): a trailing `.md` is the only normalization, so a
	// payload that already names the file keeps its exact path.
	const stem = title.endsWith('.md') ? title.slice(0, -'.md'.length) : title;
	let round = 0;
	let file = candidatePath(stem, round);
	while (pathTaken(file, deps.exists)) {
		round += 1;
		file = candidatePath(stem, round);
	}

	const linktextForPath = deps.linktextForPath ?? defaultLinktextForPath;
	const lines = members.map((member) => `- [[${linktextForPath(member)}]]`);
	const content = `# ${title}\n${lines.length > 0 ? `${lines.join('\n')}\n` : ''}`;

	return {
		ok: true,
		value: repairPlanSchema.parse({
			id: deps.ids?.id ?? nextRepairId('plan'),
			batchId: deps.ids?.batchId ?? nextRepairId('batch'),
			reason: {
				suggestionKind: suggestion.kind,
				explanations: [
					`created MOC ${file} for community ${community} with ${members.length} member(s) in payload order`,
				],
			},
			steps: [{ kind: 'create-file', file, content }],
		}),
	};
}
