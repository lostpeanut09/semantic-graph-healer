import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';

/**
 * docs.tsdoc.test.ts - QUA-07 enforcement: every exported symbol under `src/` carries a
 * preceding TSDoc block. The firing control proves the checker can name a gap instead of
 * certifying everything, and the export floor keeps an empty or broken walk from passing.
 */

const srcDir = join(process.cwd(), 'src');

/** An exported declaration and whether it carries a preceding TSDoc block. */
interface ExportStatus {
	name: string;
	documented: boolean;
}

/** Statements that declare an export; re-exports (`export { x }`) declare nothing. */
function exportDeclarations(statements: readonly ts.Statement[]): ts.Statement[] {
	return statements.filter((statement) => {
		if (ts.isExportDeclaration(statement) || ts.isExportAssignment(statement)) return false;
		const modifiers = ts.canHaveModifiers(statement) ? ts.getModifiers(statement) : undefined;
		return modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword) ?? false;
	});
}

/** The names a declaration introduces: each declarator, or the declaration's own name. */
function declaredNames(statement: ts.Statement): string[] {
	if (ts.isVariableStatement(statement)) {
		return statement.declarationList.declarations.map((declaration) => declaration.name.getText());
	}
	if (
		ts.isFunctionDeclaration(statement) ||
		ts.isClassDeclaration(statement) ||
		ts.isInterfaceDeclaration(statement) ||
		ts.isTypeAliasDeclaration(statement) ||
		ts.isEnumDeclaration(statement)
	) {
		return statement.name ? [statement.name.text] : ['default export'];
	}
	return [];
}

/** Every exported symbol in `source` with its documentation status. */
function exportStatus(source: string, fileName = 'probe.ts'): ExportStatus[] {
	const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
	return exportDeclarations(file.statements).flatMap((statement) => {
		const documented = ts.getJSDocCommentsAndTags(statement).length > 0;
		return declaredNames(statement).map((name) => ({ name, documented }));
	});
}

/**
 * The exported symbols of `source` that have no preceding TSDoc block. Used by the
 * enforcement test below; exported so the checker itself is testable.
 */
export function undocumentedExports(source: string, fileName = 'probe.ts'): string[] {
	return exportStatus(source, fileName)
		.filter((symbol) => !symbol.documented)
		.map((symbol) => symbol.name);
}

function walkTsFiles(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) return walkTsFiles(full);
		return entry.name.endsWith('.ts') ? [full] : [];
	});
}

describe('TSDoc on public APIs (QUA-07)', () => {
	it('fires: names exactly the undocumented export of a synthetic source', () => {
		const source = [
			'/** A documented constant. */',
			'export const documented = 1;',
			'export function undocumented(): void {}',
			'export { documented as renamed };',
		].join('\n');
		expect(undocumentedExports(source)).toEqual(['undocumented']);
	});

	it('documents every exported symbol under src/ (at least 40 seen)', () => {
		const files = walkTsFiles(srcDir);
		expect(files.length).toBeGreaterThan(0);
		let seen = 0;
		const missing: string[] = [];
		for (const file of files) {
			const status = exportStatus(readFileSync(file, 'utf8'), file);
			seen += status.length;
			for (const symbol of status) {
				if (!symbol.documented) missing.push(`${relative(process.cwd(), file)}#${symbol.name}`);
			}
		}
		// A broken walk (wrong cwd, empty src) must not pass vacuously.
		expect(seen).toBeGreaterThanOrEqual(40);
		expect(missing, `undocumented exports:\n${missing.join('\n')}`).toEqual([]);
	});
});
