import { describe, expect, it } from 'vitest';
import { parseLinktext } from 'obsidian';
import {
	applyBodyLinkEdit,
	applyFrontmatterLinkEdit,
	applyFrontmatterLinkInsert,
	applyFrontmatterTagInsert,
	assertFrontmatterParseable,
	assertSafeLinkText,
	assertSafeTagText,
	frontmatterRange,
	locateReference,
	rewriteLinkToken,
	spliceToken,
	type LinkEditPrimitives,
} from '../../../src/core/repair/linkEdit';

/** The production primitives are Obsidian's own; the test uses the real parse and a fake target formatter. */
const primitives: LinkEditPrimitives = {
	parseLinktext: (link) => parseLinktext(link),
	fileToLinktext: (target, _source, omitExtension = true) =>
		omitExtension && target.endsWith('.md') ? target.slice(0, -3) : target,
};

describe('frontmatterRange', () => {
	it('returns the cached frontmatter position untouched when present', () => {
		const cached = {
			frontmatterPosition: {
				start: { line: 0, col: 0, offset: 0 },
				end: { line: 2, col: 3, offset: 10 },
			},
		};
		expect(frontmatterRange('---\na: b\n---\n', cached)).toEqual(cached.frontmatterPosition);
	});

	it('falls back to a strict --- pair scan when the cache has no position', () => {
		const content = '---\nup: A\n---\nbody\n';
		const range = frontmatterRange(content, {});
		expect(range).not.toBeNull();
		expect(range?.start.offset).toBe(0);
		expect(range?.end.offset).toBe(content.indexOf('---\nbody') + 3);
	});

	it('accepts CRLF delimiters without moving the offsets', () => {
		const content = '---\r\nup: A\r\n---\r\nbody\r\n';
		const range = frontmatterRange(content, {});
		expect(range?.start.offset).toBe(0);
		expect(range?.end.offset).toBe(content.indexOf('---\r\nbody') + 3);
	});

	it('refuses when the scan is not exactly one opening and one closing delimiter', () => {
		expect(frontmatterRange('---\na: b\n---\nmore\n---\n', {})).toBeNull();
		expect(frontmatterRange('---\na: b\n', {})).toBeNull();
	});

	it('returns null when the file has no frontmatter block', () => {
		expect(frontmatterRange('# title\n\nbody\n', {})).toBeNull();
		expect(frontmatterRange('text\n---\na: b\n---\n', {})).toBeNull();
	});
});

describe('assertFrontmatterParseable', () => {
	it('accepts a file with no frontmatter', () => {
		expect(assertFrontmatterParseable('# body\n', {}).ok).toBe(true);
	});

	it('accepts a file whose cached frontmatter parsed', () => {
		const content = '---\nup: "[[A]]"\n---\n';
		expect(assertFrontmatterParseable(content, { frontmatter: { up: '[[A]]' } }).ok).toBe(true);
	});

	it('rejects a visible frontmatter block the cache could not parse', () => {
		const content = '---\nup: [[A\n---\n';
		const result = assertFrontmatterParseable(content, { frontmatter: null });
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error.kind).toBe('unparseable_frontmatter');
	});

	it('rejects a frontmatter block with no parsed value at all', () => {
		const content = '---\nup: A\n---\n';
		const result = assertFrontmatterParseable(content, {
			frontmatterPosition: {
				start: { line: 0, col: 0, offset: 0 },
				end: { line: 2, col: 3, offset: content.length },
			},
		});
		expect(result.ok).toBe(false);
	});
});

describe('locateReference', () => {
	it('locates the single body occurrence and returns the inner-text offsets', () => {
		const content = '# A\n\nBody link to [[C]].\n';
		const result = locateReference(content, { link: 'C', original: 'C' }, 'body');
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		const tokenAt = content.indexOf('[[C]]');
		expect(result.value).toEqual({ start: tokenAt + 2, end: tokenAt + 3, token: 'C' });
		expect(content.slice(result.value.start, result.value.end)).toBe('C');
	});

	it('normalizes an original that already carries the brackets', () => {
		const content = 'x [[C|alias]] y\n';
		const result = locateReference(content, { link: 'C', original: '[[C|alias]]' }, 'body');
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value.token).toBe('C|alias');
	});

	it('rejects an ambiguous token instead of guessing which occurrence to edit', () => {
		const content = '[[B]] and [[B]]\n';
		const result = locateReference(content, { link: 'B', original: 'B' }, 'body', 1);
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error.kind).toBe('ambiguous');
	});

	it('rejects two identical references even when the occurrence count matches: it cannot disambiguate', () => {
		const content = '[[B]] and [[B]]\n';
		const result = locateReference(content, { link: 'B', original: 'B' }, 'body', 2);
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error.kind).toBe('ambiguous');
	});

	it('reports a typed not_found when the authored text is absent', () => {
		const result = locateReference('no links here\n', { link: 'B', original: 'B' }, 'body');
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error.kind).toBe('not_found');
	});

	it('never matches a body occurrence when the scope is frontmatter', () => {
		const content = '---\nup: "[[A]]"\n---\n\nBody [[A]].\n';
		const range = frontmatterRange(content, {});
		expect(range).not.toBeNull();
		if (range === null) return;
		const result = locateReference(content, { link: 'A', original: 'A' }, { frontmatter: range });
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value.start).toBeLessThan(range.end.offset);
		expect(content.slice(result.value.start, result.value.end)).toBe('A');
	});

	it('rejects a markdown-link original as an unsupported token shape', () => {
		const result = locateReference('see [alias](B.md)\n', { link: 'B', original: '[alias](B.md)' }, 'body');
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error.kind).toBe('unsupported_link');
	});
});

describe('assertSafeLinkText', () => {
	it('accepts ordinary vault paths', () => {
		for (const text of ['B', 'folder/B', 'note.name', 'B-2 (copy)']) {
			expect(assertSafeLinkText(text).ok, text).toBe(true);
		}
	});

	it('rejects every YAML-hostile character in the table', () => {
		const hostile = [
			'evil"]',
			'a\nb',
			'back\\slash',
			'pipe|name',
			'hash#name',
			"quote'name",
		];
		for (const text of hostile) {
			const result = assertSafeLinkText(text);
			expect(result.ok, JSON.stringify(text)).toBe(false);
			if (result.ok) continue;
			expect(result.error.kind).toBe('unsafe_link_text');
		}
	});
});

describe('rewriteLinkToken', () => {
	it('changes only the path segment and keeps the subpath and alias', () => {
		const result = rewriteLinkToken('B#heading|shown', 'notes/Target.md', 'A.md', primitives);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value).toBe('notes/Target#heading|shown');
	});

	it('keeps a block subpath', () => {
		const result = rewriteLinkToken('B#^block', 'C.md', 'A.md', primitives);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value).toBe('C#^block');
	});

	it('rejects a generated path that would inject YAML-hostile text', () => {
		const hostile: LinkEditPrimitives = { ...primitives, fileToLinktext: () => 'evil"]' };
		const result = rewriteLinkToken('B', 'evil".md', 'A.md', hostile);
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error.kind).toBe('unsafe_link_text');
	});
});

describe('spliceToken', () => {
	const fixtures = [
		'---\nup: "[[A]]"\n---\n\nBody [[A]] and [[B|alias]].\n',
		'plain [[C]] link\n',
		'---\nrel:\n  - "[[A]]"\n---\n',
	];

	it('preserves every byte outside the replaced token (property over fixtures)', () => {
		for (const content of fixtures) {
			const located = locateReference(content, { link: 'A', original: 'A' }, 'body');
			if (!located.ok) continue;
			const replacement = 'REPLACED';
			const after = spliceToken(content, located.value, replacement);
			expect(after.slice(0, located.value.start)).toBe(content.slice(0, located.value.start));
			expect(after.slice(located.value.start + replacement.length)).toBe(
				content.slice(located.value.end),
			);
		}
	});

	it('is a no-op when the replacement equals the located token', () => {
		const content = 'x [[C]] y\n';
		const located = locateReference(content, { link: 'C', original: 'C' }, 'body');
		expect(located.ok).toBe(true);
		if (!located.ok) return;
		expect(spliceToken(content, located.value, located.value.token)).toBe(content);
	});
});

describe('applyFrontmatterLinkEdit', () => {
	it('splices the frontmatter token only, leaving the body occurrence byte-identical', () => {
		const content = '---\nup: "[[A]]"\ntags: [hub]\n---\n\nBody [[A]].\n';
		const result = applyFrontmatterLinkEdit(content, {}, 'A', 'B');
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value).toBe('---\nup: "[[B]]"\ntags: [hub]\n---\n\nBody [[A]].\n');
	});

	it('rejects when the token exists only in the body', () => {
		const content = '---\nup: x\n---\n\nBody [[A]].\n';
		const result = applyFrontmatterLinkEdit(content, {}, 'A', 'B');
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error.kind).toBe('not_found');
	});

	it('rejects a replacement that would start a YAML comment in an unquoted scalar', () => {
		const content = '---\nup: [[A]]\n---\n';
		const result = applyFrontmatterLinkEdit(content, {}, 'A', 'B #x');
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error.kind).toBe('unsafe_link_text');
	});

	it('rejects a replacement that would introduce a mapping in an unquoted scalar', () => {
		const result = applyFrontmatterLinkEdit('---\nup: [[A]]\n---\n', {}, 'A', 'B: x');
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error.kind).toBe('unsafe_link_text');
	});

	it('rejects a quote that would close the quoted scalar it is spliced into', () => {
		const result = applyFrontmatterLinkEdit('---\nup: "[[A]]"\n---\n', {}, 'A', 'B"x');
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error.kind).toBe('unsafe_link_text');
	});

	it('accepts a hash inside a quoted scalar, where YAML cannot read it as a comment', () => {
		const result = applyFrontmatterLinkEdit('---\nup: "[[A]]"\n---\n', {}, 'A', 'B#x');
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value).toBe('---\nup: "[[B#x]]"\n---\n');
	});
});

describe('applyFrontmatterLinkInsert', () => {
	it('adds a new key line before the closing delimiter', () => {
		const content = '---\nup: "[[A]]"\n---\n\nbody\n';
		const result = applyFrontmatterLinkInsert(content, {}, 'down', 'C');
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value).toBe('---\nup: "[[A]]"\ndown: "[[C]]"\n---\n\nbody\n');
	});

	it('appends an item to an existing list value', () => {
		const content = '---\nrel:\n  - "[[A]]"\n---\n';
		const result = applyFrontmatterLinkInsert(content, {}, 'rel', 'C');
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value).toBe('---\nrel:\n  - "[[A]]"\n  - "[[C]]"\n---\n');
	});

	it('fills an empty scalar value', () => {
		const content = '---\nrel: ""\n---\n';
		const result = applyFrontmatterLinkInsert(content, {}, 'rel', 'C');
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value).toBe('---\nrel: "[[C]]"\n---\n');
	});

	it('rejects an occupied scalar key instead of rewriting it', () => {
		const content = '---\nrel: "[[A]]"\n---\n';
		const result = applyFrontmatterLinkInsert(content, {}, 'rel', 'C');
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error.kind).toBe('key_occupied');
	});

	it('rejects a file without a frontmatter block', () => {
		const result = applyFrontmatterLinkInsert('# body\n', {}, 'rel', 'C');
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error.kind).toBe('no_frontmatter_range');
	});

	it('rejects a hostile link text before any splice', () => {
		const result = applyFrontmatterLinkInsert('---\na: b\n---\n', {}, 'rel', 'pipe|name');
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error.kind).toBe('unsafe_link_text');
	});
});

describe('assertSafeTagText', () => {
	it('accepts ordinary tags and strips a single leading #', () => {
		expect(assertSafeTagText('chemistry')).toEqual({ ok: true, value: 'chemistry' });
		expect(assertSafeTagText('#chemistry')).toEqual({ ok: true, value: 'chemistry' });
		expect(assertSafeTagText('science/organic-chem_2')).toEqual({
			ok: true,
			value: 'science/organic-chem_2',
		});
	});

	it('refuses whitespace, control, newline, #-only and YAML-hostile tags', () => {
		for (const tag of ['#', '', 'a b', 'a\tb', 'a\nb', 'a\rb', 'a\x00b', 'a,b', 'a:b', 'a[b', 'a]b', 'a"b', "a'b", '##x', 'a#b']) {
			const result = assertSafeTagText(tag);
			expect(result.ok, JSON.stringify(tag)).toBe(false);
			if (result.ok) continue;
			expect(result.error.kind).toBe('unsafe_link_text');
		}
	});
});

describe('applyFrontmatterTagInsert (shape table)', () => {
	it('absent key appends a two-line tags block before the closing delimiter', () => {
		const content = '---\nup: A\n---\n\nbody\n';
		const result = applyFrontmatterTagInsert(content, {}, 'chemistry');
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value).toBe('---\nup: A\ntags:\n  - chemistry\n---\n\nbody\n');
	});

	it('block list appends after the last item at the first-item indent', () => {
		const content = '---\ntags:\n  - hub\n  - x\n---\nbody\n';
		const result = applyFrontmatterTagInsert(content, {}, 'chemistry');
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value).toBe('---\ntags:\n  - hub\n  - x\n  - chemistry\n---\nbody\n');
	});

	it('flow list appends inside the brackets', () => {
		const content = '---\ntags: [a, b]\n---\nbody\n';
		const result = applyFrontmatterTagInsert(content, {}, 'chemistry');
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value).toBe('---\ntags: [a, b, chemistry]\n---\nbody\n');
	});

	it('empty flow list gains the tag without a leading comma', () => {
		const result = applyFrontmatterTagInsert('---\ntags: []\n---\n', {}, 'chemistry');
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value).toBe('---\ntags: [chemistry]\n---\n');
	});

	it('scalar tags converts to a two-item block list preserving the scalar', () => {
		const content = '---\ntags: x\n---\nbody\n';
		const result = applyFrontmatterTagInsert(content, {}, 'chemistry');
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value).toBe('---\ntags:\n  - x\n  - chemistry\n---\nbody\n');
	});

	it('quoted scalar tags converts preserving the unquoted value', () => {
		const result = applyFrontmatterTagInsert('---\ntags: "x"\n---\n', {}, 'chemistry');
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value).toBe('---\ntags:\n  - x\n  - chemistry\n---\n');
	});

	it('comma/space scalar tags converts preserving every listed tag', () => {
		const result = applyFrontmatterTagInsert('---\ntags: x, y z\n---\n', {}, 'chemistry');
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value).toBe('---\ntags:\n  - x\n  - y\n  - z\n  - chemistry\n---\n');
	});

	it('empty scalar tags becomes a one-item block list', () => {
		for (const [content, expected] of [
			['---\ntags:\n---\nbody\n', '---\ntags:\n  - chemistry\n---\nbody\n'],
			['---\ntags: ""\n---\nbody\n', '---\ntags:\n  - chemistry\n---\nbody\n'],
		] as const) {
			const result = applyFrontmatterTagInsert(content, {}, 'chemistry');
			expect(result.ok).toBe(true);
			if (!result.ok) continue;
			expect(result.value).toBe(expected);
		}
	});

	it('missing frontmatter prepends a tags block leaving the body bytes intact', () => {
		const content = '# Title\n\nBody #chemistry stays.\n';
		const result = applyFrontmatterTagInsert(content, {}, 'chemistry');
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value).toBe('---\ntags:\n  - chemistry\n---\n# Title\n\nBody #chemistry stays.\n');
	});

	it('refuses to prepend a second block when a delimiter-led file fails the strict scan', () => {
		for (const content of [
			'---\ntags: [x]\n---\nbody\n\n---\nmore\n',
			'---\ntags: [x]\n...\nbody\n',
			'\uFEFF---\ntags: [x]\n---\nbody\n',
		]) {
			const result = applyFrontmatterTagInsert(content, {}, 'chemistry');
			expect(result.ok, content).toBe(false);
			if (result.ok) continue;
			expect(result.error.kind).toBe('no_frontmatter_range');
		}
		const bodyOnly = applyFrontmatterTagInsert('# T\n\n---\n', {}, 'chemistry');
		expect(bodyOnly.ok).toBe(true);
	});

	it('strips a single leading # from the inserted tag', () => {
		const result = applyFrontmatterTagInsert('---\nup: A\n---\n', {}, '#chemistry');
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value).toBe('---\nup: A\ntags:\n  - chemistry\n---\n');
	});

	it('refuses an exact duplicate and a nested child of the tag (typed, never a second line)', () => {
		for (const content of [
			'---\ntags:\n  - chemistry\n---\n',
			'---\ntags: [chemistry]\n---\n',
			'---\ntags: chemistry\n---\n',
			'---\ntags:\n  - chemistry/organic\n---\n',
		]) {
			const result = applyFrontmatterTagInsert(content, {}, 'chemistry');
			expect(result.ok, content).toBe(false);
			if (result.ok) continue;
			expect(result.error.kind).toBe('already_present');
		}
	});

	it('treats a case-variant existing tag as already present', () => {
		const result = applyFrontmatterTagInsert('---\ntags: [Chemistry]\n---\n', {}, 'chemistry');
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error.kind).toBe('already_present');
	});

	it('allows a nested tag when only its parent prefix is present', () => {
		const result = applyFrontmatterTagInsert('---\ntags: [chemistry]\n---\n', {}, 'chemistry/organic');
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value).toBe('---\ntags: [chemistry, chemistry/organic]\n---\n');
	});

	it('refuses unparseable YAML with a typed error, never reserializing', () => {
		const result = applyFrontmatterTagInsert('---\ntags: [x\n---\n', { frontmatter: null }, 'chemistry');
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error.kind).toBe('unparseable_frontmatter');
	});

	it('refuses malicious tag text before any splice', () => {
		for (const tag of ['a b', 'a\n- evil', 'a\x00b', '#', 'a]b', 'a:b']) {
			const result = applyFrontmatterTagInsert('---\nup: A\n---\n', {}, tag);
			expect(result.ok, JSON.stringify(tag)).toBe(false);
			if (result.ok) continue;
			expect(result.error.kind).toBe('unsafe_link_text');
		}
	});

	it('preserves every byte outside the insertion across shapes', () => {
		const cases: readonly (readonly [string, string])[] = [
			['---\nup: A\n---\n\nbody\n', '---\nup: A\ntags:\n  - chemistry\n---\n\nbody\n'],
			['---\ntags: [a]\nother: keep\n---\n\nbody\n', '---\ntags: [a, chemistry]\nother: keep\n---\n\nbody\n'],
		];
		for (const [content, expected] of cases) {
			const result = applyFrontmatterTagInsert(content, {}, 'chemistry');
			expect(result.ok).toBe(true);
			if (!result.ok) continue;
			expect(result.value).toBe(expected);
		}
	});
});

describe('applyBodyLinkEdit', () => {
	it('rewrites the authored body token', () => {
		const result = applyBodyLinkEdit('Body [[C|alias]].\n', 'C|alias', 'B|alias');
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.value).toBe('Body [[B|alias]].\n');
	});
});
