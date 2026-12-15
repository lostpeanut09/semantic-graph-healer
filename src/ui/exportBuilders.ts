/**
 * Pure export content builders over a detection report: CSV, JSON and
 * Markdown findings plus the Markdown Health Report. Every builder takes
 * plain report data (and an injected `generatedAt` where the format stamps
 * one) - no Obsidian access, no settings, no clock reads - so exported
 * content can only ever carry report material (T-09-11).
 */
import { compareCodeUnits } from '../core/detection/id';
import type { DetectionReport, Finding } from '../core/detection/types';

/** Separator joining a finding's notes into one CSV/Markdown cell. */
const NOTES_SEPARATOR = '; ';

/** Human labels for the core density band ids; unknown ids render verbatim. */
const DENSITY_BAND_LABELS: Readonly<Record<string, string>> = Object.freeze({
	sparse: 'Sparse',
	typical: 'Typical',
	dense: 'Dense',
	hyperlinked: 'Hyperlinked',
});

/**
 * RFC 4180 field quoting with spreadsheet formula neutralization: a field that
 * (after optional spaces/tabs) begins with =, +, -, @, | or % is prefixed with
 * a single quote so spreadsheet apps treat it as text, never a formula.
 */
function csvField(value: string): string {
	const safe = /^[ \t]*[=+\-@|%]/.test(value) ? `'${value}` : value;
	if (/[",\r\n]/.test(safe)) return `"${safe.replace(/"/g, '""')}"`;
	return safe;
}

/** Markdown cell escaping: backslashes and pipes escaped, line breaks folded to spaces so a row stays one line. */
function escapeCell(value: string): string {
	return value.replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/[\r\n]+/g, ' ');
}

/** ISO stamp for an injected epoch-ms clock value; builders never read the clock themselves. */
function generatedLine(generatedAt: number): string {
	return `Generated: ${new Date(generatedAt).toISOString()}`;
}

/** Findings with per-kind counts in canonical code-unit kind order. */
function kindCounts(findings: readonly Finding[]): Array<{ kind: string; count: number }> {
	const counts = new Map<string, number>();
	for (const finding of findings) counts.set(finding.kind, (counts.get(finding.kind) ?? 0) + 1);
	return [...counts.entries()]
		.map(([kind, count]) => ({ kind, count }))
		.sort((one, two) => compareCodeUnits(one.kind, two.kind));
}

/** One Markdown findings-table row; every cell escaped so hostile text cannot break the row. */
function findingRow(finding: Finding): string {
	const cells = [
		finding.id,
		finding.kind,
		String(finding.confidence),
		finding.notes.join(NOTES_SEPARATOR),
		finding.explanation,
		finding.suggestion.kind,
	];
	return `| ${cells.map(escapeCell).join(' | ')} |`;
}

/**
 * Findings as CSV under the pinned header
 * `id,kind,confidence,notes,explanation,suggestionKind`, in report order:
 * RFC 4180 quoting round-trips commas, quotes and newlines exactly.
 */
export function findingsToCsv(report: DetectionReport): string {
	const lines = ['id,kind,confidence,notes,explanation,suggestionKind'];
	for (const finding of report.findings) {
		lines.push(
			[
				finding.id,
				finding.kind,
				String(finding.confidence),
				finding.notes.join(NOTES_SEPARATOR),
				finding.explanation,
				finding.suggestion.kind,
			]
				.map(csvField)
				.join(','),
		);
	}
	return lines.join('\n');
}

/**
 * Findings as the pinned automation envelope
 * `{generatedAt, health, graph, factCoverage, findings:[...]}`; `generatedAt`
 * is the caller's injected clock value, never read here.
 */
export function findingsToJson(report: DetectionReport, generatedAt: number): string {
	const envelope = {
		generatedAt,
		health: report.health,
		graph: report.graph,
		factCoverage: report.factCoverage,
		findings: report.findings.map((finding) => ({
			id: finding.id,
			kind: finding.kind,
			confidence: finding.confidence,
			notes: [...finding.notes],
			explanation: finding.explanation,
			suggestion: { kind: finding.suggestion.kind, payload: { ...finding.suggestion.payload } },
		})),
	};
	return JSON.stringify(envelope, null, 2);
}

/**
 * Findings as Markdown: a title heading, the generated stamp, a per-kind
 * counts table in code-unit kind order, and one escaped table row per
 * finding in report order.
 */
export function findingsToMarkdown(report: DetectionReport, generatedAt: number): string {
	const lines = [
		'# Findings',
		'',
		generatedLine(generatedAt),
		'',
		'## Findings by kind',
		'',
		'| Kind | Count |',
		'| --- | --- |',
	];
	for (const { kind, count } of kindCounts(report.findings)) {
		lines.push(`| ${escapeCell(kind)} | ${count} |`);
	}
	lines.push('', '## Findings', '', '| Id | Kind | Confidence | Notes | Explanation | Suggestion |', '| --- | --- | --- | --- | --- | --- |');
	for (const finding of report.findings) lines.push(findingRow(finding));
	return lines.join('\n');
}

/**
 * The Health Report as Markdown: the four 0..1 axes, the density band
 * through the formatter-local label map (unknown ids render raw), the graph
 * counters and fact coverage, and exactly the top-10 findings by confidence
 * descending with id-ascending tie-break.
 */
export function healthReportToMarkdown(report: DetectionReport, generatedAt: number): string {
	const { health } = report;
	const bandLabel = DENSITY_BAND_LABELS[health.densityBand] ?? health.densityBand;
	const top = [...report.findings]
		.sort((one, two) => two.confidence - one.confidence || compareCodeUnits(one.id, two.id))
		.slice(0, 10);
	const lines = [
		'# Health report',
		'',
		generatedLine(generatedAt),
		'',
		'## Scores',
		'',
		'| Axis | Score |',
		'| --- | --- |',
		`| Connectivity | ${health.connectivity} |`,
		`| Link integrity | ${health.linkIntegrity} |`,
		`| Structure | ${health.structure} |`,
		`| Freshness | ${health.freshness} |`,
		`| Density band | ${escapeCell(bandLabel)} |`,
		'',
		'## Graph',
		'',
		`- Nodes: ${report.graph.nodes}`,
		`- Edges: ${report.graph.edges}`,
		`- Unresolved: ${report.graph.unresolved}`,
		`- Notes with facts: ${report.factCoverage.notesWithFacts} of ${report.factCoverage.totalNotes}`,
		'',
		'## Top findings',
		'',
		'| Rank | Id | Kind | Confidence | Explanation |',
		'| --- | --- | --- | --- | --- |',
	];
	top.forEach((finding, index) => {
		const cells = [
			String(index + 1),
			finding.id,
			finding.kind,
			String(finding.confidence),
			finding.explanation,
		];
		lines.push(`| ${cells.map(escapeCell).join(' | ')} |`);
	});
	return lines.join('\n');
}
