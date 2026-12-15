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
	/**
	 * Existing vault paths for case-folded unique-ify: folded once per plan
	 * call, so a collision is detected in either casing direction against an
	 * exact-case `exists` probe. Absent = probe-only folding.
	 */
	readonly existingPaths?: readonly string[];
	/** Link text for a member path; injected by the registry wrapper (planner.ts owns the helper). */
	readonly linktextForPath: (path: string) => string;
	/** Ids forwarded from planForSuggestion; production callers omit them. */
	readonly ids?: { readonly id?: string; readonly batchId?: string };
}

/** The only payload the create-moc planner trusts: the Phase 06 MocSuggestion shape. */
const createMocPayloadSchema = z.object({
	community: z.number(),
	title: z.string(),
	members: z.array(z.string()),
});

/** True when the folded path set or the probe reports the path taken. */
function pathTaken(
	path: string,
	exists: ((path: string) => boolean) | undefined,
	folded: ReadonlySet<string> | undefined,
): boolean {
	if (folded?.has(path.toLowerCase()) === true) return true;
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
	deps: MocPlannerDeps,
): Result<RepairPlan, RepairError> {
	const refuse = (message: string): Result<RepairPlan, RepairError> =>
		err({ kind: 'unknown_suggestion', suggestionKind: suggestion.kind, message });
	const payload = createMocPayloadSchema.safeParse(suggestion.payload);
	if (!payload.success) {
		return refuse('create-moc payload malformed');
	}
	const { community, title, members } = payload.data;
	if (title.trim().length === 0) {
		return refuse('create-moc payload title is empty');
	}
	// The title becomes a file path and a heading line: traversal segments,
	// backslashes and control characters (incl. newlines) are refused typed.
	if (
		// eslint-disable-next-line no-control-regex -- control characters are exactly what is refused
		/[\u0000-\u001f\u007f\\]/.test(title) ||
		title.split('/').some((segment) => segment === '..')
	) {
		return refuse('create-moc payload title is not a safe path');
	}
	if (members.some((member) => member.trim().length === 0)) {
		return refuse('create-moc payload members must be non-empty paths');
	}

	// Title verbatim (OQ-1): a trailing `.md` is the only normalization, so a
	// payload that already names the file keeps its exact path.
	const stem = title.endsWith('.md') ? title.slice(0, -'.md'.length) : title;
	const folded =
		deps.existingPaths === undefined
			? undefined
			: new Set(deps.existingPaths.map((path) => path.toLowerCase()));
	let round = 0;
	let file = candidatePath(stem, round);
	while (pathTaken(file, deps.exists, folded) && round < 1000) {
		round += 1;
		file = candidatePath(stem, round);
	}
	if (pathTaken(file, deps.exists, folded)) {
		return refuse('create-moc could not find a free path');
	}

	const lines = members.map((member) => `- [[${deps.linktextForPath(member)}]]`);
	const content = `# ${title}\n${lines.length > 0 ? `${lines.join('\n')}\n` : ''}`;

	return {
		ok: true,
		value: repairPlanSchema.parse({
			id: deps.ids?.id ?? nextRepairId('plan'),
			batchId: deps.ids?.batchId ?? nextRepairId('batch'),
			reason: {
				suggestionKind: suggestion.kind,
				explanations: [
					`created ${file} (community ${community}, ${members.length} members)`,
				],
			},
			steps: [{ kind: 'create-file', file, content }],
		}),
	};
}
