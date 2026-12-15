/**
 * Link-token locator and byte-preserving frontmatter splice.
 *
 * Every search is bounded by the metadata scope (body or the frontmatter block),
 * occurrence counts are compared before anything is edited, and the splice only
 * replaces the token's inner text so every other byte survives exactly. No YAML
 * is ever parsed or re-serialized here - the frontmatter is edited by minimal
 * text splice, and the metadata cache stays the parse oracle.
 */
import type { Result } from '../../model/errors';
import type { RepairError } from './repairPlan';

/** One position in a file, structurally compatible with Obsidian's `Loc`. */
export interface Loc {
	readonly line: number;
	readonly col: number;
	readonly offset: number;
}

/** A range in a file, structurally compatible with Obsidian's `Pos`. */
export interface Pos {
	readonly start: Loc;
	readonly end: Loc;
}

/** Where a reference may live: the whole body, or the frontmatter block only. */
export type LinkScope = 'body' | { readonly frontmatter: Pos };

/** The cache fields a token search consumes. */
export interface CachedLinkReference {
	readonly link: string;
	readonly original: string;
}

/** The subset of cached metadata this module reads. */
export interface FrontmatterCacheShape {
	readonly frontmatterPosition?: Pos | null;
	readonly frontmatter?: unknown;
	/** True when a cache entry exists at all; a cache that parsed the file and found no frontmatter value means a parse failure. */
	readonly cacheAvailable?: boolean;
}

/** A wikilink token found in the text: inner text and its offsets. */
export interface LocatedToken {
	readonly start: number;
	readonly end: number;
	readonly token: string;
}

/** Every failure of the locator/splice, as serializable tagged data. */
export type LinkEditError =
	| { kind: 'not_found'; token: string; message: string }
	| { kind: 'ambiguous'; token: string; found: number; expected: number; message: string }
	| { kind: 'unsupported_link'; original: string; message: string }
	| { kind: 'corrupt_metadata'; message: string }
	| { kind: 'unparseable_frontmatter'; message: string }
	| { kind: 'no_frontmatter_range'; message: string }
	| { kind: 'key_occupied'; key: string; message: string }
	| { kind: 'already_present'; tag: string; message: string }
	| { kind: 'unsafe_link_text'; text: string; message: string };

/** Maps a splice failure to the repair error the plan contract exposes. */
export function repairErrorFromLinkEdit(path: string, error: LinkEditError): RepairError {
	switch (error.kind) {
		case 'unparseable_frontmatter':
			return { kind: 'unparseable_frontmatter', path, message: error.message };
		case 'ambiguous':
			return { kind: 'ambiguous_link', path, message: error.message };
		case 'unsafe_link_text':
			return { kind: 'unsafe_link_text', path, message: error.message };
		default:
			return { kind: 'pre_state_mismatch', path, message: error.message };
	}
}

/** Obsidian's own link helpers, injected so the core stays obsidian-free and tests can fake them. */
export interface LinkEditPrimitives {
	/** Obsidian's `parseLinktext`: path and subpath (`#heading`, `#^block`). */
	parseLinktext(link: string): { readonly path: string; readonly subpath: string };
	/** Obsidian's `fileToLinktext`: the link text the vault resolves for a target. */
	fileToLinktext(targetPath: string, sourcePath: string, omitMdExtension?: boolean): string;
}

/** One line of a text block, its offsets excluding the line break. */
interface LineSpan {
	readonly start: number;
	readonly end: number;
	readonly text: string;
}

/** The opening/closing delimiter lines are the only `---` lines a strict scan accepts. */
const DELIMITER_LINE = /^---[ \t]*\r?$/gm;

/** Characters that would break a YAML scalar or the wikilink grammar when spliced. */
const UNSAFE_LINK_TEXT = /[[\]|#"'\\\r\n]/u;

/** Escapes one literal for use inside a RegExp. */
function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Every non-overlapping occurrence of a literal in `text`, without a whole-file search. */
function allOffsets(text: string, literal: string): number[] {
	const pattern = new RegExp(escapeRegExp(literal), 'gu');
	const offsets: number[] = [];
	for (const match of text.matchAll(pattern)) {
		if (match.index !== undefined) offsets.push(match.index);
	}
	return offsets;
}

/** Lines of a text block with their exact offsets. */
function lineSpans(text: string): LineSpan[] {
	const spans: LineSpan[] = [];
	let start = 0;
	for (const match of text.matchAll(/\r?\n/g)) {
		const end = match.index ?? start;
		spans.push({ start, end, text: text.slice(start, end) });
		start = end + match[0].length;
	}
	spans.push({ start, end: text.length, text: text.slice(start) });
	return spans;
}

/** A syntactically usable range: finite offsets, ordered, inside the content. */
function isUsableRange(range: Pos | null | undefined, length: number): range is Pos {
	if (range === null || range === undefined) return false;
	const { start, end } = range;
	const usable = (loc: Loc | undefined): boolean =>
		loc !== undefined &&
		Number.isFinite(loc.offset) &&
		loc.offset >= 0 &&
		loc.offset <= length &&
		Number.isFinite(loc.line) &&
		Number.isFinite(loc.col);
	return usable(start) && usable(end) && start.offset <= end.offset;
}

/** The loc for one offset, derived from the content itself. */
function locAt(content: string, offset: number): Loc {
	const before = content.slice(0, offset);
	let line = 0;
	let lineStart = 0;
	for (const match of before.matchAll(/\n/g)) {
		line += 1;
		lineStart = (match.index ?? 0) + 1;
	}
	return { line, col: offset - lineStart, offset };
}

/**
 * The frontmatter block range: the cache's own position when it is usable,
 * otherwise a strict scan that accepts exactly one opening and one closing
 * `---` delimiter line. Anything else is refused - never guessed.
 */
export function frontmatterRange(content: string, cached: FrontmatterCacheShape): Pos | null {
	if (isUsableRange(cached.frontmatterPosition, content.length)) {
		return cached.frontmatterPosition;
	}
	const matches = [...content.matchAll(DELIMITER_LINE)];
	if (matches.length !== 2) return null;
	const [open, close] = matches;
	if (open === undefined || close === undefined) return null;
	if (open.index !== 0) return null;
	const closeAt = close.index ?? -1;
	if (closeAt <= 0) return null;
	return {
		start: { line: 0, col: 0, offset: 0 },
		end: locAt(content, closeAt + 3),
	};
}

/**
 * A frontmatter block the cache could not parse is a typed rejection: the
 * splice would edit text whose YAML shape is unknown. No block or a parsed one
 * is accepted.
 */
export function assertFrontmatterParseable(
	content: string,
	cached: FrontmatterCacheShape,
): Result<void, LinkEditError> {
	const range = frontmatterRange(content, cached);
	if (range === null) return { ok: true, value: undefined };
	if (cached.frontmatter !== null && cached.frontmatter !== undefined) {
		return { ok: true, value: undefined };
	}
	// A cache entry that exists but carries no frontmatter value means the YAML did
	// not parse; an explicit null is that same verdict, while no cache at all is
	// unknown and the strict scan stays the only oracle.
	if (cached.frontmatter === null || cached.cacheAvailable === true || cached.frontmatterPosition != null) {
		return {
			ok: false,
			error: {
				kind: 'unparseable_frontmatter',
				message: 'the file has a frontmatter block the metadata cache could not parse',
			},
		};
	}
	return { ok: true, value: undefined };
}

/** The authored inner text of a cache reference, with either bracket convention normalized. */
export function authoredInnerText(original: string): string | null {
	const trimmed = original.startsWith('!') ? original.slice(1) : original;
	if (trimmed.startsWith('[[') && trimmed.endsWith(']]')) {
		return trimmed.slice(2, -2);
	}
	// A markdown link `[text](target)` is a different token shape this splicer does not edit.
	if (trimmed.startsWith('[') && trimmed.includes('](')) return null;
	return trimmed;
}

/** The scoped slice and the offset its first byte has in the whole file. */
function scopedText(content: string, scope: LinkScope): { text: string; base: number } {
	if (scope === 'body') return { text: content, base: 0 };
	const start = scope.frontmatter.start.offset;
	const end = scope.frontmatter.end.offset;
	return { text: content.slice(start, end), base: start };
}

/**
 * Locates the unique wikilink token for a cache reference inside the scope.
 *
 * The occurrence count is compared with `expectedOccurrences` (how many cache
 * references map to the same authored text in this scope): any mismatch is
 * `ambiguous`, and so is a match greater than one - two identical references
 * cannot be told apart, so the edit is skipped with a report instead of guessed.
 */
export function locateReference(
	content: string,
	reference: CachedLinkReference,
	scope: LinkScope,
	expectedOccurrences = 1,
): Result<LocatedToken, LinkEditError> {
	const inner = authoredInnerText(reference.original);
	if (inner === null || inner.length === 0 || /[\r\n]/u.test(inner)) {
		return {
			ok: false,
			error: {
				kind: 'unsupported_link',
				original: reference.original,
				message: 'the cache reference is not a single-line wikilink token',
			},
		};
	}
	const token = `[[${inner}]]`;
	const { text, base } = scopedText(content, scope);
	const offsets = allOffsets(text, token);
	if (offsets.length === 0) {
		return {
			ok: false,
			error: { kind: 'not_found', token: inner, message: `no [[${inner}]] inside the scope` },
		};
	}
	if (offsets.length !== expectedOccurrences || offsets.length !== 1) {
		return {
			ok: false,
			error: {
				kind: 'ambiguous',
				token: inner,
				found: offsets.length,
				expected: expectedOccurrences,
				message: `[[${inner}]] occurs ${offsets.length} times but ${expectedOccurrences} reference(s) expected; refusing to guess`,
			},
		};
	}
	const first = offsets[0];
	if (first === undefined) {
		return {
			ok: false,
			error: { kind: 'not_found', token: inner, message: `no [[${inner}]] inside the scope` },
		};
	}
	const start = base + first + 2;
	return { ok: true, value: { start, end: start + inner.length, token: inner } };
}

/**
 * The strict tag-text boundary (T-08-07): tag text is untrusted at the splice,
 * so one leading `#` is stripped (normalizeTags semantics) and the remainder
 * must carry no whitespace/control/newline and no YAML-hostile characters
 * (`[]{},:#"'|\`) that could break out of the list it lands in. Returns the
 * normalized tag to insert.
 */
export function assertSafeTagText(text: string): Result<string, LinkEditError> {
	const stripped = text.startsWith('#') ? text.slice(1) : text;
	if (stripped.length === 0 || /[\s\p{C}[\]{} ,:#"'\\|]/gu.test(stripped)) {
		return {
			ok: false,
			error: {
				kind: 'unsafe_link_text',
				text,
				message: 'tag text contains a character that is unsafe inside frontmatter',
			},
		};
	}
	return { ok: true, value: stripped };
}

/** Rejects link text that could break YAML when spliced into frontmatter. */
export function assertSafeLinkText(text: string): Result<void, LinkEditError> {
	if (UNSAFE_LINK_TEXT.test(text)) {
		return {
			ok: false,
			error: {
				kind: 'unsafe_link_text',
				text,
				message: 'link text contains a character that is unsafe inside frontmatter',
			},
		};
	}
	return { ok: true, value: undefined };
}

/**
 * Rewrites the path segment of a token, keeping its subpath (`#heading`,
 * `#^block`) and alias. The new path text comes from the injected Obsidian
 * primitive, never from concatenating a vault path by hand; the alias is
 * everything from the first `|`, exactly as Obsidian's own link grammar splits it.
 */
export function rewriteLinkToken(
	token: string,
	newPath: string,
	sourcePath: string,
	primitives: LinkEditPrimitives,
): Result<string, LinkEditError> {
	const barIndex = token.search(/\|/);
	const aliasSuffix = barIndex === -1 ? '' : token.slice(barIndex);
	const withoutAlias = barIndex === -1 ? token : token.slice(0, barIndex);
	const parsed = primitives.parseLinktext(withoutAlias);
	const generated = primitives.fileToLinktext(newPath, sourcePath, true);
	const safe = assertSafeLinkText(generated);
	if (!safe.ok) return safe;
	return { ok: true, value: `${generated}${parsed.subpath}${aliasSuffix}` };
}

/** Replaces one located token, preserving every byte outside it. */
export function spliceToken(content: string, located: LocatedToken, replacement: string): string {
	return content.slice(0, located.start) + replacement + content.slice(located.end);
}

/** The replacement must not be able to close the token or spill onto a new line. */
function assertSpliceSafe(replacement: string): Result<void, LinkEditError> {
	if (/[[\]\r\n]/u.test(replacement)) {
		return {
			ok: false,
			error: {
				kind: 'unsafe_link_text',
				text: replacement,
				message: 'the replacement link text would break the token or the line',
			},
		};
	}
	return { ok: true, value: undefined };
}

/**
 * The replacement must not change the YAML shape of the scalar it lands in.
 * The line around the token decides the context: an odd quote count before it
 * means it is inside that quoted scalar, where only the matching quote (or a
 * backslash, for double quotes) could close it early; outside quotes a ` #`
 * comment, a `: ` mapping or a quote that would open a scalar is refused.
 */
function assertYamlSpliceSafe(
	prefix: string,
	suffix: string,
	replacement: string,
): Result<void, LinkEditError> {
	const unsafe = (message: string): Result<void, LinkEditError> => ({
		ok: false,
		error: { kind: 'unsafe_link_text', text: replacement, message },
	});
	const opensDouble = ((prefix.match(/"/gu)?.length ?? 0) % 2 === 1) && !suffix.startsWith('"');
	const opensSingle = ((prefix.match(/'/gu)?.length ?? 0) % 2 === 1) && !suffix.startsWith("'");
	if (opensDouble) {
		if (replacement.includes('"') || replacement.includes('\\')) {
			return unsafe('the replacement would close the quoted YAML scalar');
		}
		return { ok: true, value: undefined };
	}
	if (opensSingle) {
		if (replacement.includes("'")) {
			return unsafe('the replacement would close the quoted YAML scalar');
		}
		return { ok: true, value: undefined };
	}
	if (/["']/u.test(replacement)) return unsafe('the replacement would open a quoted YAML scalar');
	if (/(:\s|\s#)/u.test(replacement)) {
		return unsafe('the replacement would change the YAML shape of the value');
	}
	return { ok: true, value: undefined };
}

/** Applies a frontmatter link edit by minimal splice: locate inside the block, replace the token. */
export function applyFrontmatterLinkEdit(
	content: string,
	cached: FrontmatterCacheShape,
	from: string,
	to: string,
): Result<string, LinkEditError> {
	const safe = assertSpliceSafe(to);
	if (!safe.ok) return safe;
	const parseable = assertFrontmatterParseable(content, cached);
	if (!parseable.ok) return parseable;
	const range = frontmatterRange(content, cached);
	if (range === null) {
		return {
			ok: false,
			error: { kind: 'no_frontmatter_range', message: 'the file has no frontmatter block to edit' },
		};
	}
	const located = locateReference(content, { link: from, original: from }, { frontmatter: range });
	if (!located.ok) return located;
	// The line around the token decides the YAML context the splice must not break.
	const lineStart = content.lastIndexOf('\n', located.value.start - 1) + 1;
	const lineEndIndex = content.indexOf('\n', located.value.end);
	const lineEnd = lineEndIndex === -1 ? content.length : lineEndIndex;
	const yamlSafe = assertYamlSpliceSafe(
		content.slice(lineStart, located.value.start),
		content.slice(located.value.end, lineEnd),
		to,
	);
	if (!yamlSafe.ok) return yamlSafe;
	return { ok: true, value: spliceToken(content, located.value, to) };
}

/**
 * Inserts a link under a frontmatter key without re-serializing the YAML:
 * a new key line when the key is absent, a new list item when the key already
 * holds a list, and the value of an empty scalar. An occupied scalar is a
 * typed refusal - converting a scalar to a list is a structural rewrite this
 * minimal splicer does not perform.
 */
export function applyFrontmatterLinkInsert(
	content: string,
	cached: FrontmatterCacheShape,
	key: string,
	linktext: string,
): Result<string, LinkEditError> {
	const safe = assertSafeLinkText(linktext);
	if (!safe.ok) return safe;
	const parseable = assertFrontmatterParseable(content, cached);
	if (!parseable.ok) return parseable;
	const range = frontmatterRange(content, cached);
	if (range === null) {
		return {
			ok: false,
			error: { kind: 'no_frontmatter_range', message: 'the file has no frontmatter block to edit' },
		};
	}
	const block = content.slice(range.start.offset, range.end.offset);
	const lines = lineSpans(block);
	const keyPattern = new RegExp(`^${escapeRegExp(key)}[ \\t]*:`, 'mu');
	const keyMatches = [...block.matchAll(new RegExp(keyPattern.source, 'gmu'))];
	if (keyMatches.length > 1) {
		return {
			ok: false,
			error: { kind: 'key_occupied', key, message: `frontmatter key ${key} appears more than once` },
		};
	}
	const value = `"[[${linktext}]]"`;
	if (keyMatches.length === 0) {
		// Insert a whole new line just before the closing delimiter.
		const closing = lines[lines.length - 1];
		if (closing === undefined || !/^---[ \t]*\r?$/u.test(closing.text)) {
			return {
				ok: false,
				error: {
					kind: 'no_frontmatter_range',
					message: 'the frontmatter block has no closing delimiter line',
				},
			};
		}
		const at = range.start.offset + closing.start;
		const before = content.slice(0, at);
		const separator = before.length === 0 || before.endsWith('\n') ? '' : '\n';
		return {
			ok: true,
			value: `${before}${separator}${key}: ${value}\n${content.slice(at)}`,
		};
	}

	const keyMatch = keyMatches[0];
	if (keyMatch === undefined) {
		return {
			ok: false,
			error: { kind: 'key_occupied', key, message: `could not read the ${key} line` },
		};
	}
	const keyLineIndex = lines.findIndex(
		(line) =>
			keyMatch.index !== undefined && keyMatch.index >= line.start && keyMatch.index <= line.end,
	);
	const keyLine = lines[keyLineIndex];
	if (keyLine === undefined) {
		return {
			ok: false,
			error: { kind: 'key_occupied', key, message: `could not read the ${key} line` },
		};
	}
	const keyIndent = keyLine.text.length - keyLine.text.trimStart().length;
	const valueStart = keyLine.start + keyMatch[0].length;
	const valueEnd = keyLine.end;
	const currentValue = block.slice(valueStart, valueEnd).trim();

	// A list value: append one item after its last item line, at the first item's indent.
	let lastItem: LineSpan | null = null;
	let itemIndent = '';
	for (const line of lines.slice(keyLineIndex + 1)) {
		const indent = line.text.length - line.text.trimStart().length;
		const trimmed = line.text.trim();
		if (trimmed === '') continue;
		if (indent <= keyIndent) break;
		if (trimmed.startsWith('-')) {
			if (lastItem === null) itemIndent = line.text.slice(0, indent);
			lastItem = line;
		}
	}
	if (lastItem !== null) {
		const at = range.start.offset + lastItem.end;
		return {
			ok: true,
			value: `${content.slice(0, at)}\n${itemIndent}- ${value}${content.slice(at)}`,
		};
	}

	if (currentValue === '' || currentValue === '""' || currentValue === "''") {
		return {
			ok: true,
			value:
				content.slice(0, range.start.offset + valueStart) +
				` ${value}` +
				content.slice(range.start.offset + valueEnd),
		};
	}

	return {
		ok: false,
		error: {
			kind: 'key_occupied',
			key,
			message: `frontmatter key ${key} already holds a scalar; refusing to rewrite it`,
		},
	};
}

/**
 * Inserts one tag under the `tags` key without re-serializing the YAML.
 *
 * Copied from {@link applyFrontmatterLinkInsert} with two deliberate
 * inversions, both safe because the memento keeps the before-image: a file
 * with NO frontmatter block gets a prepended `tags:` block (the link version
 * refuses `no_frontmatter_range`), and a scalar `tags:` value converts to a
 * block list preserving its tag(s) (the link version refuses `key_occupied`).
 * Shapes covered: absent key, block list, flow list, scalar (incl. quoted and
 * comma/space separated), empty scalar, and no block. A tag that is already
 * present - exactly, or as a nested child of the tag (`chemistry/organic`
 * already satisfies `chemistry`) - is a typed `already_present` refusal,
 * never a duplicate line. Unparseable YAML stays a typed refusal.
 *
 * Deviation noted: Obsidian's `processFrontMatter` guideline would reserialize
 * the block; the byte splice is kept deliberately so the memento before-image
 * stays exact and every other byte survives untouched.
 */
export function applyFrontmatterTagInsert(
	content: string,
	cached: FrontmatterCacheShape,
	tag: string,
): Result<string, LinkEditError> {
	const safe = assertSafeTagText(tag);
	if (!safe.ok) return safe;
	const normalized = safe.value;
	const parseable = assertFrontmatterParseable(content, cached);
	if (!parseable.ok) return parseable;
	const range = frontmatterRange(content, cached);
	if (range === null) {
		// Prepend only when absence is proven: no delimiter opens the file.
		// A delimiter-led file whose strict scan failed (extra body `---`,
		// BOM, `...` close) is refused, never given a second block.
		const first = content.split(/\r?\n/, 1)[0]?.replace(/^\uFEFF/, '') ?? '';
		if (/^---[ \t]*$/.test(first)) {
			return {
				ok: false,
				error: { kind: 'no_frontmatter_range', message: 'frontmatter not locatable; refusing a second block' },
			};
		}
		return { ok: true, value: `---\ntags:\n  - ${normalized}\n---\n${content}` };
	}
	const block = content.slice(range.start.offset, range.end.offset);
	const lines = lineSpans(block);
	const key = 'tags';
	const keyPattern = new RegExp(`^${escapeRegExp(key)}[ \\t]*:`, 'gmu');
	const keyMatches = [...block.matchAll(keyPattern)];
	if (keyMatches.length > 1) {
		return {
			ok: false,
			error: { kind: 'key_occupied', key, message: `frontmatter key ${key} appears more than once` },
		};
	}
	const already = (): Result<string, LinkEditError> => ({
		ok: false,
		error: {
			kind: 'already_present',
			tag: normalized,
			message: `tag ${normalized} is already present in frontmatter`,
		},
	});
	// Tag presence is case-insensitive (Obsidian indexes tags caselessly);
	// the inserted text keeps its authored casing.
	const loweredNormalized = normalized.toLowerCase();
	const present = (values: readonly string[]): boolean =>
		values.some((v) => {
			const lowered = v.toLowerCase();
			return lowered === loweredNormalized || lowered.startsWith(`${loweredNormalized}/`);
		});
	if (keyMatches.length === 0) {
		const closing = lines[lines.length - 1];
		if (closing === undefined || !/^---[ \t]*\r?$/u.test(closing.text)) {
			return {
				ok: false,
				error: {
					kind: 'no_frontmatter_range',
					message: 'the frontmatter block has no closing delimiter line',
				},
			};
		}
		const at = range.start.offset + closing.start;
		const before = content.slice(0, at);
		const separator = before.length === 0 || before.endsWith('\n') ? '' : '\n';
		return {
			ok: true,
			value: `${before}${separator}${key}:\n  - ${normalized}\n${content.slice(at)}`,
		};
	}

	const keyMatch = keyMatches[0];
	if (keyMatch === undefined || keyMatch.index === undefined) {
		return {
			ok: false,
			error: { kind: 'key_occupied', key, message: `could not read the ${key} line` },
		};
	}
	const keyLineIndex = lines.findIndex(
		(line) => keyMatch.index !== undefined && keyMatch.index >= line.start && keyMatch.index <= line.end,
	);
	const keyLine = lines[keyLineIndex];
	if (keyLine === undefined) {
		return {
			ok: false,
			error: { kind: 'key_occupied', key, message: `could not read the ${key} line` },
		};
	}
	const keyIndent = keyLine.text.length - keyLine.text.trimStart().length;
	const valueStart = keyLine.start + keyMatch[0].length;
	const valueEnd = keyLine.end;
	const rawValue = block.slice(valueStart, valueEnd).trim();

	// Block list: append after the last item at the first item's indent.
	let lastItem: LineSpan | null = null;
	let itemIndent = '  ';
	const itemValues: string[] = [];
	for (const line of lines.slice(keyLineIndex + 1)) {
		const indent = line.text.length - line.text.trimStart().length;
		const trimmed = line.text.trim();
		if (trimmed === '') continue;
		if (indent <= keyIndent) break;
		if (trimmed.startsWith('-')) {
			if (lastItem === null) itemIndent = line.text.slice(0, indent);
			lastItem = line;
			const item = unquoteScalar(trimmed.slice(1)).replace(/^#/, '');
			if (item.length > 0) itemValues.push(item);
		}
	}
	if (lastItem !== null) {
		if (present(itemValues)) return already();
		const at = range.start.offset + lastItem.end;
		return {
			ok: true,
			value: `${content.slice(0, at)}\n${itemIndent}- ${normalized}${content.slice(at)}`,
		};
	}

	// Flow list on the key line: append inside the brackets.
	if (rawValue.startsWith('[')) {
		const closeAt = rawValue.indexOf(']');
		if (closeAt === -1) {
			return {
				ok: false,
				error: { kind: 'unparseable_frontmatter', message: 'the flow list under tags is not closed' },
			};
		}
		const inner = rawValue.slice(1, closeAt);
		const flowValues = inner
			.split(',')
			.map((part) => unquoteScalar(part).replace(/^#/, '').trim())
			.filter((part) => part.length > 0);
		if (present(flowValues)) return already();
		const absoluteClose = range.start.offset + valueStart + (block.slice(valueStart, valueEnd).indexOf(']'));
		const insertion = flowValues.length === 0 ? normalized : `, ${normalized}`;
		return {
			ok: true,
			value: `${content.slice(0, absoluteClose)}${insertion}${content.slice(absoluteClose)}`,
		};
	}

	// Scalar (incl. empty): convert the value region to a block list.
	const scalarValues =
		rawValue === '' || rawValue === '""' || rawValue === "''"
			? []
			: unquoteScalar(rawValue)
					.split(/[,\s]+/)
					.map((part) => part.replace(/^#/, ''))
					.filter((part) => part.length > 0);
	if (present(scalarValues)) return already();
	const items = [...scalarValues, normalized]
		.map((value) => `\n  - ${value}`)
		.join('');
	return {
		ok: true,
		value:
			content.slice(0, range.start.offset + valueStart) +
			items +
			content.slice(range.start.offset + valueEnd),
	};
}

/** Rewrites one authored body link token. */
export function applyBodyLinkEdit(
	content: string,
	from: string,
	to: string,
): Result<string, LinkEditError> {
	const safe = assertSpliceSafe(to);
	if (!safe.ok) return safe;
	const located = locateReference(content, { link: from, original: from }, 'body');
	if (!located.ok) return located;
	return { ok: true, value: spliceToken(content, located.value, to) };
}

// ---------------------------------------------------------------------------
// Conflict-resolution edits: value rewrite and link removal
// ---------------------------------------------------------------------------

/** One region of the frontmatter block, relative to the block's own start. */
interface BlockRegion {
	readonly start: number;
	readonly end: number;
}

/** Length of the line break starting at `at` in `text` (0 when none). */
function lineBreakLength(text: string, at: number): number {
	if (text[at] !== '\n') return 0;
	return text[at - 1] === '\r' ? 2 : 1;
}

/** A YAML scalar without its surrounding quotes, trimmed. */
function unquoteScalar(text: string): string {
	const trimmed = text.trim();
	if (
		trimmed.length >= 2 &&
		((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
			(trimmed.startsWith("'") && trimmed.endsWith("'")))
	) {
		return trimmed.slice(1, -1);
	}
	return trimmed;
}

/**
 * The value region of one frontmatter key: from just after its colon to the
 * next line at the same or a shallower indent. A duplicate key is refused.
 */
function keyValueRegion(block: string, key: string): Result<BlockRegion, LinkEditError> {
	const lines = lineSpans(block);
	const matches = [...block.matchAll(new RegExp(`^${escapeRegExp(key)}[ \\t]*:`, 'gmu'))];
	const match = matches[0];
	if (match === undefined || match.index === undefined) {
		return {
			ok: false,
			error: { kind: 'not_found', token: key, message: `frontmatter key ${key} is absent` },
		};
	}
	if (matches.length > 1) {
		return {
			ok: false,
			error: { kind: 'key_occupied', key, message: `frontmatter key ${key} appears more than once` },
		};
	}
	const keyLineIndex = lines.findIndex((line) => match.index >= line.start && match.index <= line.end);
	const keyLine = lines[keyLineIndex];
	if (keyLine === undefined) {
		return {
			ok: false,
			error: { kind: 'key_occupied', key, message: `could not read the ${key} line` },
		};
	}
	const keyIndent = keyLine.text.length - keyLine.text.trimStart().length;
	const start = match.index + match[0].length;
	let end = block.length;
	for (const line of lines.slice(keyLineIndex + 1)) {
		if (line.text.trim() === '') continue;
		const indent = line.text.length - line.text.trimStart().length;
		if (indent <= keyIndent) {
			end = line.start;
			break;
		}
	}
	return { ok: true, value: { start, end } };
}

/** A value spliced into a scalar must be non-empty and stay on one line. */
function assertSingleLineValue(text: string): Result<void, LinkEditError> {
	if (text.length === 0 || /[\r\n]/u.test(text)) {
		return {
			ok: false,
			error: {
				kind: 'unsafe_link_text',
				text,
				message: 'the value must be non-empty and single-line',
			},
		};
	}
	return { ok: true, value: undefined };
}

/**
 * The replacement must not close the YAML scalar it is spliced into: inside
 * quotes the same quote (or a backslash) is refused, unquoted a new leading
 * indicator or an inline `: ` / ` #` is refused.
 */
function assertRewriteSafe(
	from: string,
	to: string,
	before: string,
	after: string,
): Result<void, LinkEditError> {
	const quoted = (before === '"' && after === '"') || (before === "'" && after === "'");
	if (quoted) {
		if (to.includes(before) || (before === '"' && to.includes('\\'))) {
			return {
				ok: false,
				error: {
					kind: 'unsafe_link_text',
					text: to,
					message: 'the replacement would close the quoted YAML scalar',
				},
			};
		}
		return { ok: true, value: undefined };
	}
	const leading = (text: string): boolean => /^[\s\-?:,[\]{}#&*!|>'"%@`]/u.test(text);
	if ((leading(to) && !leading(from)) || /(:\s|\s#)/u.test(to)) {
		return {
			ok: false,
			error: {
				kind: 'unsafe_link_text',
				text: to,
				message: 'the replacement would change the YAML shape of the value',
			},
		};
	}
	return { ok: true, value: undefined };
}

/**
 * Removes one located token and, when the token is the sole value of its line,
 * the whole line with its break. Any other shape is a typed refusal: a partial
 * removal would leave a dangling list dash or an empty quoted scalar.
 */
function removeSoleToken(
	content: string,
	range: Pos,
	block: string,
	tokenStart: number,
	fullToken: string,
	key: string,
): Result<string, LinkEditError> {
	const lines = lineSpans(block);
	const line = lines.find((span) => tokenStart >= span.start && tokenStart <= span.end);
	if (line === undefined) {
		return { ok: false, error: { kind: 'not_found', token: fullToken, message: 'no line holds the token' } };
	}
	const trimmed = line.text.trim();
	const item = trimmed.startsWith('-') ? unquoteScalar(trimmed.slice(1)) : null;
	const colon = line.text.indexOf(':');
	const scalar = colon === -1 ? null : unquoteScalar(line.text.slice(colon + 1));
	if (item !== fullToken && scalar !== fullToken) {
		return {
			ok: false,
			error: {
				kind: 'key_occupied',
				key,
				message: `the token ${fullToken} is not the sole value of its line; refusing to guess the removal span`,
			},
		};
	}
	const removeStart = line.start;
	const removeEnd = line.end + lineBreakLength(block, line.end);
	return {
		ok: true,
		value: content.slice(0, range.start.offset + removeStart) + content.slice(range.start.offset + removeEnd),
	};
}

/**
 * Rewrites the unique `from` token inside one frontmatter key's value region to
 * `to`. When `to` already occurs under the key, the loser is removed instead of
 * duplicating the winner. Every byte outside the edit survives exactly.
 */
export function applyFrontmatterValueRewrite(
	content: string,
	cached: FrontmatterCacheShape,
	key: string,
	from: string,
	to: string,
): Result<string, LinkEditError> {
	const fromSafe = assertSingleLineValue(from);
	if (!fromSafe.ok) return fromSafe;
	const toSafe = assertSingleLineValue(to);
	if (!toSafe.ok) return toSafe;
	const parseable = assertFrontmatterParseable(content, cached);
	if (!parseable.ok) return parseable;
	const range = frontmatterRange(content, cached);
	if (range === null) {
		return {
			ok: false,
			error: { kind: 'no_frontmatter_range', message: 'the file has no frontmatter block to edit' },
		};
	}
	const block = content.slice(range.start.offset, range.end.offset);
	const region = keyValueRegion(block, key);
	if (!region.ok) return region;
	const scoped = block.slice(region.value.start, region.value.end);
	const offsets = allOffsets(scoped, from);
	if (offsets.length === 0) {
		return {
			ok: false,
			error: { kind: 'not_found', token: from, message: `no ${from} under frontmatter key ${key}` },
		};
	}
	if (offsets.length > 1) {
		return {
			ok: false,
			error: {
				kind: 'ambiguous',
				token: from,
				found: offsets.length,
				expected: 1,
				message: `${from} occurs ${offsets.length} times under ${key}; refusing to guess`,
			},
		};
	}
	const at = region.value.start + (offsets[0] ?? 0);
	if (allOffsets(scoped, to).length > 0) {
		return removeSoleToken(content, range, block, at, from, key);
	}
	const before = content[range.start.offset + at - 1] ?? '';
	const after = content[range.start.offset + at + from.length] ?? '';
	const rewriteSafe = assertRewriteSafe(from, to, before, after);
	if (!rewriteSafe.ok) return rewriteSafe;
	return {
		ok: true,
		value:
			content.slice(0, range.start.offset + at) +
			to +
			content.slice(range.start.offset + at + from.length),
	};
}

/**
 * Removes the unique `[[linktext]]` token under one frontmatter key: its list
 * item line, or the whole key line when the key is a scalar holding exactly it.
 */
export function applyFrontmatterLinkRemove(
	content: string,
	cached: FrontmatterCacheShape,
	key: string,
	linktext: string,
): Result<string, LinkEditError> {
	const safe = assertSafeLinkText(linktext);
	if (!safe.ok) return safe;
	const parseable = assertFrontmatterParseable(content, cached);
	if (!parseable.ok) return parseable;
	const range = frontmatterRange(content, cached);
	if (range === null) {
		return {
			ok: false,
			error: { kind: 'no_frontmatter_range', message: 'the file has no frontmatter block to edit' },
		};
	}
	const block = content.slice(range.start.offset, range.end.offset);
	const region = keyValueRegion(block, key);
	if (!region.ok) return region;
	const fullToken = `[[${linktext}]]`;
	const offsets = allOffsets(block.slice(region.value.start, region.value.end), fullToken);
	if (offsets.length === 0) {
		return {
			ok: false,
			error: { kind: 'not_found', token: linktext, message: `no ${fullToken} under key ${key}` },
		};
	}
	if (offsets.length > 1) {
		return {
			ok: false,
			error: {
				kind: 'ambiguous',
				token: linktext,
				found: offsets.length,
				expected: 1,
				message: `${fullToken} occurs ${offsets.length} times under ${key}; refusing to guess`,
			},
		};
	}
	return removeSoleToken(content, range, block, region.value.start + (offsets[0] ?? 0), fullToken, key);
}

/** Removes the unique authored body link token, including a leading embed `!`. */
export function applyBodyLinkRemove(content: string, linktext: string): Result<string, LinkEditError> {
	const safe = assertSafeLinkText(linktext);
	if (!safe.ok) return safe;
	const located = locateReference(content, { link: linktext, original: linktext }, 'body');
	if (!located.ok) return located;
	const innerStart = located.value.start;
	const tokenStart = content[innerStart - 3] === '!' ? innerStart - 3 : innerStart - 2;
	const tokenEnd = located.value.end + 2;
	return { ok: true, value: content.slice(0, tokenStart) + content.slice(tokenEnd) };
}
