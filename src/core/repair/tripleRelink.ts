/**
 * Triple Relink: turns one `triple-relink` suggestion into a sequential,
 * pre-state-verified three-file repair plan.
 *
 * The direct A->C edge decides the interpretation. When it is a frontmatter
 * link the plan is a chain rewrite - A's link is retargeted from C to B, B
 * gains the link to C under the same key, C's reciprocal backlink is
 * retargeted from A to B - recorded as `chain-rewrite`. When it is a body
 * link the documented default is add-only (add A->B and B->C, keep A->C),
 * recorded as `add-only`; deleting a user-authored body link is the explicit
 * destructive variant `replace-direct`, only on `removeDirect: true`.
 *
 * This module never writes: every step is executed by the verified,
 * serialized write path in executor.ts. It reads with `vault.read` (never
 * cachedRead), validates cached metadata before mapping a reference to a
 * token, and asserts the pre-state of all three files before building a plan.
 */
import * as z from 'zod/mini';
import { type Result } from '../../model/errors';
import { fnv1aHex } from '../../model/hash';
import { cachedMetadataShapeSchema } from '../../model/schemas';
import type { Suggestion } from '../detection/types';
import {
	assertFrontmatterParseable,
	authoredInnerText,
	frontmatterRange,
	repairErrorFromLinkEdit,
	rewriteLinkToken,
	type CachedLinkReference,
	type FrontmatterCacheShape,
	type LinkEditPrimitives,
	type Pos,
} from './linkEdit';
import {
	repairPlanSchema,
	type RepairError,
	type RepairPlan,
	type RepairStep,
	type RepairVault,
} from './repairPlan';

/** Vault path resolution, backed by Obsidian's own primitives in production. */
export interface LinkResolver {
	parseLinktext(link: string): { readonly path: string; readonly subpath: string };
	linktextPath(link: string): string;
	resolveLinkpath(linkpath: string, sourcePath: string): string | null;
	fileToLinktext(targetPath: string, sourcePath: string): string;
}

/** The cached metadata fields this planner consumes. */
export interface CachedNoteMetadata extends FrontmatterCacheShape {
	readonly links?: readonly CachedLinkReference[];
	readonly embeds?: readonly CachedLinkReference[];
	readonly frontmatterLinks?: readonly (CachedLinkReference & { readonly key: string })[];
}

/** The metadata cache as the planner sees it. */
export interface MetadataOracle {
	getFileCache(path: string): CachedNoteMetadata | null;
}

/** Everything a triple-relink plan needs; all collaborators injected. */
export interface TripleRelinkDeps {
	readonly vault: RepairVault;
	readonly links: LinkResolver;
	readonly metadata: MetadataOracle;
	readonly primitives?: LinkEditPrimitives;
	readonly ids?: { readonly id?: string; readonly batchId?: string };
	/** Explicit destructive choice: replace the direct A->C body link instead of add-only. */
	readonly removeDirect?: boolean;
}

/** The payload contract comes from structuralGaps.ts; only string paths are trusted. */
const tripleRelinkPayloadSchema = z.object({
	source: z.string(),
	middle: z.string(),
	target: z.string(),
});

/** One note as the planner sees it: fresh content plus validated cached metadata. */
interface NoteState {
	readonly path: string;
	readonly content: string;
	readonly cached: CachedNoteMetadata;
}

/** One cached reference with its provenance and frontmatter key. */
interface ReferenceEntry {
	readonly reference: CachedLinkReference;
	readonly provenance: 'frontmatter' | 'body';
	readonly key?: string;
}

/** How many plans this session has built directly, so fallback ids never collide. */
let fallbackIdCounter = 0;

/** The validated frontmatter position, or null when the cache has no usable one. */
function positionOf(raw: { readonly frontmatterPosition?: unknown }): Pos | null {
	const position = raw.frontmatterPosition;
	if (position === null || typeof position !== 'object') return null;
	const candidate = position as {
		start?: { line?: unknown; col?: unknown; offset?: unknown };
		end?: { line?: unknown; col?: unknown; offset?: unknown };
	};
	const isLoc = (loc: { line?: unknown; col?: unknown; offset?: unknown } | undefined): boolean =>
		loc !== undefined &&
		typeof loc.line === 'number' &&
		typeof loc.col === 'number' &&
		typeof loc.offset === 'number';
	if (!isLoc(candidate.start) || !isLoc(candidate.end)) return null;
	return candidate as Pos;
}

/** Reads one note fresh and validates its cached metadata before any mapping. */
async function readNote(
	path: string,
	deps: TripleRelinkDeps,
): Promise<Result<NoteState, RepairError>> {
	if (deps.vault.getFile(path) === null) {
		return { ok: false, error: { kind: 'not_found', path, message: `${path} does not exist` } };
	}
	let content: string;
	try {
		content = await deps.vault.read(path);
	} catch (cause) {
		return {
			ok: false,
			error: {
				kind: 'vault',
				path,
				message: cause instanceof Error ? cause.message : String(cause),
			},
		};
	}
	const rawCache = deps.metadata.getFileCache(path);
	const raw = rawCache ?? {};
	const shape = cachedMetadataShapeSchema.safeParse(raw);
	if (!shape.success) {
		return {
			ok: false,
			error: {
				kind: 'pre_state_mismatch',
				path,
				message: `the metadata cache for ${path} is malformed: ${shape.error.issues
					.map((issue) => issue.message)
					.join('; ')}`,
			},
		};
	}
	const cached: CachedNoteMetadata = {
		...shape.data,
		frontmatterPosition: positionOf(raw),
		frontmatter: (raw as { frontmatter?: unknown }).frontmatter,
		cacheAvailable: rawCache !== null,
	};
	const parseable = assertFrontmatterParseable(content, cached);
	if (!parseable.ok) {
		return { ok: false, error: repairErrorFromLinkEdit(path, parseable.error) };
	}
	return { ok: true, value: { path, content, cached } };
}

/** Every cached reference of a note, frontmatter first, with its provenance. */
function referencesOf(note: NoteState): ReferenceEntry[] {
	const frontmatter = (note.cached.frontmatterLinks ?? []).map(
		(reference): ReferenceEntry => ({
			reference,
			provenance: 'frontmatter',
			key: reference.key,
		}),
	);
	const body = [...(note.cached.links ?? []), ...(note.cached.embeds ?? [])].map(
		(reference): ReferenceEntry => ({ reference, provenance: 'body' }),
	);
	return [...frontmatter, ...body];
}

/** Whether one cached reference resolves to `targetPath` from `fromPath`. */
function resolvesTo(
	entry: ReferenceEntry,
	fromPath: string,
	targetPath: string,
	links: LinkResolver,
): boolean {
	return links.resolveLinkpath(links.linktextPath(entry.reference.link), fromPath) === targetPath;
}

/** The first reference from `fromPath` that resolves to `targetPath`. */
function findResolved(
	entries: readonly ReferenceEntry[],
	fromPath: string,
	targetPath: string,
	links: LinkResolver,
): ReferenceEntry | undefined {
	return entries.find((entry) => resolvesTo(entry, fromPath, targetPath, links));
}

/** The parsed frontmatter value of one key, or undefined. */
function frontmatterValue(frontmatter: unknown, key: string): unknown {
	if (frontmatter === null || typeof frontmatter !== 'object') return undefined;
	return (frontmatter as Record<string, unknown>)[key];
}

/** Primitives are the resolver's own Obsidian-backed helpers unless a caller overrides them. */
function primitivesOf(deps: TripleRelinkDeps): LinkEditPrimitives {
	return (
		deps.primitives ?? {
			parseLinktext: (link) => deps.links.parseLinktext(link),
			fileToLinktext: (targetPath, sourcePath, omitMdExtension) =>
				omitMdExtension === false
					? `${deps.links.fileToLinktext(targetPath, sourcePath)}.md`
					: deps.links.fileToLinktext(targetPath, sourcePath),
		}
	);
}

/** Builds the validated plan with a recorded interpretation. */
function buildPlan(
	steps: readonly RepairStep[],
	interpretation: string,
	deps: TripleRelinkDeps,
): Result<RepairPlan, RepairError> {
	fallbackIdCounter += 1;
	const discriminator = fnv1aHex(
		`${interpretation}\u0000${steps.map((step) => `${step.kind}:${step.file}`).join('\u0000')}`,
	);
	const id = deps.ids?.id ?? `plan-triple-${discriminator}-${fallbackIdCounter.toString(36)}`;
	const batchId = deps.ids?.batchId ?? `batch-triple-${discriminator}-${fallbackIdCounter.toString(36)}`;
	return {
		ok: true,
		value: repairPlanSchema.parse({
			id,
			batchId,
			reason: { suggestionKind: 'triple-relink', interpretation },
			steps,
		}),
	};
}

/** Builds the plan for one triple-relink suggestion, or a typed rejection. */
export async function planTripleRelink(
	suggestion: Suggestion,
	deps: TripleRelinkDeps,
): Promise<Result<RepairPlan, RepairError>> {
	const payload = tripleRelinkPayloadSchema.safeParse(suggestion.payload);
	if (!payload.success) {
		return {
			ok: false,
			error: {
				kind: 'unknown_suggestion',
				suggestionKind: suggestion.kind,
				message: 'the triple-relink payload does not carry string source/middle/target paths',
			},
		};
	}
	const { source, middle, target } = payload.data;
	if (new Set([source, middle, target]).size !== 3) {
		return {
			ok: false,
			error: {
				kind: 'pre_state_mismatch',
				path: source,
				message: 'triple relink needs three distinct notes',
			},
		};
	}

	const sourceRead = await readNote(source, deps);
	if (!sourceRead.ok) return sourceRead;
	const middleRead = await readNote(middle, deps);
	if (!middleRead.ok) return middleRead;
	const targetRead = await readNote(target, deps);
	if (!targetRead.ok) return targetRead;
	const sourceNote = sourceRead.value;
	const middleNote = middleRead.value;
	const targetNote = targetRead.value;

	const sourceRefs = referencesOf(sourceNote);
	const middleRefs = referencesOf(middleNote);
	const targetRefs = referencesOf(targetNote);

	const sourceHasMiddle = findResolved(sourceRefs, source, middle, deps.links) !== undefined;
	const middleHasTarget = findResolved(middleRefs, middle, target, deps.links) !== undefined;
	// Duplicate scan before anything else (LESSONS L-01): a re-plan after a
	// successful apply finds both links present and reports a skip, never a
	// second identical link.
	if (sourceHasMiddle && middleHasTarget) {
		return buildPlan([], 'skip-duplicate', deps);
	}
	const directFrontmatter = findResolved(sourceRefs, source, target, deps.links);
	const directBody = sourceRefs.find(
		(entry) => entry.provenance === 'body' && resolvesTo(entry, source, target, deps.links),
	);

	// The chain interpretation: A's direct link to C lives in frontmatter.
	if (directFrontmatter !== undefined && directFrontmatter.provenance === 'frontmatter') {
		const reciprocal = findResolved(targetRefs, target, source, deps.links);
		if (reciprocal === undefined || reciprocal.provenance !== 'frontmatter') {
			return {
				ok: false,
				error: {
					kind: 'no_reciprocal_chain',
					path: target,
					message: `${target} has no frontmatter backlink to ${source}; the frontmatter chain is bidirectional by definition`,
				},
			};
		}
		const key = directFrontmatter.key;
		const reciprocalKey = reciprocal.key;
		if (key === undefined || reciprocalKey === undefined) {
			return {
				ok: false,
				error: {
					kind: 'pre_state_mismatch',
					path: source,
					message: 'a frontmatter link carries no key, so no chain can be rewritten',
				},
			};
		}
		if (sourceHasMiddle) {
			return {
				ok: false,
				error: {
					kind: 'pre_state_mismatch',
					path: source,
					message: `${source} already links to ${middle}, which would duplicate the chain`,
				},
			};
		}
		if (middleHasTarget) {
			return {
				ok: false,
				error: {
					kind: 'pre_state_mismatch',
					path: middle,
					message: `${middle} already links to ${target}; a partial duplicate chain is not rewritten`,
				},
			};
		}
		if (frontmatterRange(middleNote.content, middleNote.cached) === null) {
			return {
				ok: false,
				error: {
					kind: 'pre_state_mismatch',
					path: middle,
					message: `${middle} has no frontmatter block to insert the chain link into`,
				},
			};
		}
		const middleValue = frontmatterValue(middleNote.cached.frontmatter, key);
		if (!(middleValue === undefined || Array.isArray(middleValue) || middleValue === '')) {
			return {
				ok: false,
				error: {
					kind: 'pre_state_mismatch',
					path: middle,
					message: `frontmatter key ${key} in ${middle} already holds a value; refusing to rewrite it`,
				},
			};
		}
		const primitives = primitivesOf(deps);
		const sourceInner = authoredInnerText(directFrontmatter.reference.original);
		const targetInner = authoredInnerText(reciprocal.reference.original);
		if (sourceInner === null || targetInner === null) {
			return {
				ok: false,
				error: {
					kind: 'pre_state_mismatch',
					path: source,
					message: 'a chain link is not a wikilink token this planner can splice',
				},
			};
		}
		const sourceTo = rewriteLinkToken(sourceInner, middle, source, primitives);
		if (!sourceTo.ok) return { ok: false, error: repairErrorFromLinkEdit(source, sourceTo.error) };
		const targetTo = rewriteLinkToken(targetInner, middle, target, primitives);
		if (!targetTo.ok) return { ok: false, error: repairErrorFromLinkEdit(target, targetTo.error) };
		const insertText = deps.links.fileToLinktext(target, middle);
		const steps: RepairStep[] = [
			{
				kind: 'frontmatter-link-edit',
				file: source,
				key,
				from: sourceInner,
				to: sourceTo.value,
			},
			{ kind: 'frontmatter-link-insert', file: middle, key, linktext: insertText },
			{
				kind: 'frontmatter-link-edit',
				file: target,
				key: reciprocalKey,
				from: targetInner,
				to: targetTo.value,
			},
		];
		return buildPlan(steps, 'chain-rewrite', deps);
	}

	// The body interpretation: add-only by default, replace-direct on request.
	if (directBody !== undefined) {
		const primitives = primitivesOf(deps);
		if (deps.removeDirect === true) {
			const inner = authoredInnerText(directBody.reference.original);
			if (inner === null) {
				return {
					ok: false,
					error: {
						kind: 'pre_state_mismatch',
						path: source,
						message: 'the direct body link is not a wikilink token this planner can splice',
					},
				};
			}
			const rewritten = rewriteLinkToken(inner, middle, source, primitives);
			if (!rewritten.ok) return { ok: false, error: repairErrorFromLinkEdit(source, rewritten.error) };
			const steps: RepairStep[] = [
				{ kind: 'body-link-edit', file: source, from: inner, to: rewritten.value },
			];
			if (!middleHasTarget) {
				steps.push({
					kind: 'append-link',
					file: middle,
					linktext: deps.links.fileToLinktext(target, middle),
				});
			}
			return buildPlan(steps, 'replace-direct', deps);
		}
		const steps: RepairStep[] = [];
		if (!sourceHasMiddle) {
			steps.push({
				kind: 'append-link',
				file: source,
				linktext: deps.links.fileToLinktext(middle, source),
			});
		}
		if (!middleHasTarget) {
			steps.push({
				kind: 'append-link',
				file: middle,
				linktext: deps.links.fileToLinktext(target, middle),
			});
		}
		return buildPlan(steps, steps.length === 0 ? 'skip-duplicate' : 'add-only', deps);
	}

	return {
		ok: false,
		error: {
			kind: 'pre_state_mismatch',
			path: source,
			message: `no ${source} -> ${target} link exists to relink`,
		},
	};
}
