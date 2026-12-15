import { describe, expect, it } from 'vitest';
import type { DetectorId, Finding, DetectionReport } from '../../src/core/detection/types';
import {
	findingsToCsv,
	findingsToJson,
	findingsToMarkdown,
	healthReportToMarkdown,
} from '../../src/ui/exportBuilders';

/** Injected clock value distinct from the report stamp, so tests prove injection. */
const GENERATED_AT = Date.UTC(2026, 11, 15, 10, 30, 0);

let seq = 0;

function makeFinding(overrides: Partial<Finding> = {}): Finding {
	seq += 1;
	return {
		id: `finding-${seq}`,
		kind: 'orphan',
		confidence: 0.5,
		notes: ['notes/A.md'],
		explanation: 'Note has no incoming links',
		suggestion: { kind: 'reconnect-orphan', payload: {} },
		...overrides,
	};
}

function makeReport(overrides: Partial<DetectionReport> = {}): DetectionReport {
	return {
		findings: [],
		health: {
			connectivity: 0.85,
			linkIntegrity: 0.9,
			structure: 0.75,
			freshness: 0.6,
			densityBand: 'dense',
		},
		metrics: [],
		summary: {
			notes: 42,
			edges: 137,
			unresolved: 3,
			maxInDegree: 5,
			maxOutDegree: 4,
			communityCount: 2,
			density: 0.079,
			densityBand: 'dense',
		},
		canvas: { canvases: 0, parsed: 0, skipped: [], danglingEdges: 0, findings: [] },
		generatedAt: 1700000000000,
		graph: { nodes: 42, edges: 137, unresolved: 3 },
		factCoverage: { notesWithFacts: 40, totalNotes: 42 },
		detectorErrors: [],
		...overrides,
	};
}

/** Minimal RFC 4180 reader: quoted fields, doubled quotes, embedded commas and newlines. */
function parseCsv(text: string): string[][] {
	const rows: string[][] = [];
	let row: string[] = [];
	let field = '';
	let inQuotes = false;
	for (let index = 0; index < text.length; index += 1) {
		const char = text[index]!;
		if (inQuotes) {
			if (char === '"') {
				if (text[index + 1] === '"') {
					field += '"';
					index += 1;
				} else {
					inQuotes = false;
				}
			} else {
				field += char;
			}
		} else if (char === '"' && field === '') {
			inQuotes = true;
		} else if (char === ',') {
			row.push(field);
			field = '';
		} else if (char === '\n') {
			row.push(field);
			field = '';
			rows.push(row);
			row = [];
		} else if (char !== '\r') {
			field += char;
		}
	}
	if (field !== '' || row.length > 0) {
		row.push(field);
		rows.push(row);
	}
	return rows;
}

/** Data rows of the markdown table under a `## heading` (header and separator excluded). */
function tableRowsUnder(markdown: string, heading: string): string[] {
	const section = markdown.slice(markdown.indexOf(heading));
	return section
		.split('\n')
		.filter((line) => line.startsWith('| ') && !line.startsWith('| ---') && !line.startsWith('| Id') && !line.startsWith('| Kind') && !line.startsWith('| Axis') && !line.startsWith('| Rank'));
}

describe('export builders', () => {
	it('quotes CSV fields with commas, quotes and newlines so the values round-trip exactly', () => {
		const hostile = makeFinding({
			id: 'csv-hostile',
			kind: 'broken-link',
			confidence: 0.75,
			notes: ['Notes/A, one.md', 'Notes/"quoted".md', 'Notes/B\nC.md'],
			explanation: 'First line\nSecond, with "quotes" inside',
			suggestion: { kind: 'create-note', payload: { path: 'Notes/New.md' } },
		});
		const plain = makeFinding({ id: 'csv-plain', kind: 'orphan', confidence: 1 });
		const csv = findingsToCsv(makeReport({ findings: [hostile, plain] }));
		expect(csv.startsWith('id,kind,confidence,notes,explanation,suggestionKind\n')).toBe(true);
		const rows = parseCsv(csv);
		expect(rows).toHaveLength(3);
		expect(rows[0]).toEqual(['id', 'kind', 'confidence', 'notes', 'explanation', 'suggestionKind']);
		expect(rows[1]).toEqual([
			'csv-hostile',
			'broken-link',
			'0.75',
			hostile.notes.join('; '),
			hostile.explanation,
			'create-note',
		]);
		expect(rows[2]?.[0]).toBe('csv-plain');
		expect(rows[2]?.[5]).toBe('reconnect-orphan');
	});

	it('neutralizes spreadsheet formula injection in CSV cells while keeping row/column counts', () => {
		const findings = [
			makeFinding({ id: 'csv-eq', notes: ['=2+5+cmd.md'], explanation: 'plain' }),
			makeFinding({ id: 'csv-plus', notes: ['+SUM(A1).md'], explanation: 'plain' }),
			makeFinding({ id: 'csv-minus', notes: ['-x.md'], explanation: '=cmd' }),
			makeFinding({ id: 'csv-at', notes: ['@SUM(A1).md'], explanation: 'plain' }),
			makeFinding({ id: 'csv-tab', notes: ['\t=cmd.md'], explanation: 'plain' }),
		];
		const csv = findingsToCsv(makeReport({ findings }));
		const rows = parseCsv(csv);
		expect(rows).toHaveLength(6);
		for (const row of rows.slice(1)) expect(row).toHaveLength(6);
		expect(rows[1]?.[3]).toBe("'=2+5+cmd.md");
		expect(rows[2]?.[3]).toBe("'+SUM(A1).md");
		expect(rows[3]?.[3]).toBe("'-x.md");
		expect(rows[3]?.[4]).toBe("'=cmd");
		expect(rows[4]?.[3]).toBe("'@SUM(A1).md");
		expect(rows[5]?.[3]).toBe("'\t=cmd.md");
	});

	it('emits the pinned JSON envelope with the injected generatedAt and values equal to the fixture report', () => {
		const report = makeReport({
			findings: [
				makeFinding({
					id: 'json-one',
					kind: 'cycle',
					confidence: 0.9,
					notes: ['A.md', 'B.md'],
					explanation: 'Cycle A to B',
					suggestion: { kind: 'break-cycle', payload: { path: 'B.md' } },
				}),
			],
		});
		const parsed = JSON.parse(findingsToJson(report, GENERATED_AT)) as unknown;
		expect(Object.keys(parsed as object).sort()).toEqual(
			['factCoverage', 'findings', 'generatedAt', 'graph', 'health'],
		);
		expect(parsed).toEqual({
			generatedAt: GENERATED_AT,
			health: report.health,
			graph: report.graph,
			factCoverage: report.factCoverage,
			findings: [
				{
					id: 'json-one',
					kind: 'cycle',
					confidence: 0.9,
					notes: ['A.md', 'B.md'],
					explanation: 'Cycle A to B',
					suggestion: { kind: 'break-cycle', payload: { path: 'B.md' } },
				},
			],
		});
	});

	it('renders Markdown findings with per-kind counts in code-unit order and one row per finding despite hostile pipes and newlines', () => {
		const findings = [
			makeFinding({ id: 'md-1', kind: 'orphan' }),
			makeFinding({ id: 'md-2', kind: 'cycle', notes: ['x|y.md'], explanation: 'pipe | here\nsecond line' }),
			makeFinding({ id: 'md-3', kind: 'orphan' }),
			makeFinding({ id: 'md-4', kind: 'broken-link' }),
		];
		const markdown = findingsToMarkdown(makeReport({ findings }), GENERATED_AT);
		expect(markdown.startsWith('# Findings')).toBe(true);
		const brokenAt = markdown.indexOf('| broken-link | 1 |');
		const cycleAt = markdown.indexOf('| cycle | 1 |');
		const orphanAt = markdown.indexOf('| orphan | 2 |');
		expect(brokenAt).toBeGreaterThan(-1);
		expect(cycleAt).toBeGreaterThan(brokenAt);
		expect(orphanAt).toBeGreaterThan(cycleAt);
		const rows = tableRowsUnder(markdown.slice(markdown.indexOf('## Findings\n')), '## Findings');
		expect(rows).toHaveLength(findings.length);
		expect(markdown).toContain('pipe \\| here second line');
		expect(markdown).toContain('x\\|y.md');
	});

	it('renders the Health Report axes, density label, graph counters and exactly the top-10 findings by confidence desc with id-asc tie-break', () => {
		const scored: Array<[string, number]> = [
			['f-top', 1],
			['b-tie', 0.9],
			['a-tie', 0.9],
			['f-08', 0.8],
			['f-07', 0.7],
			['f-06', 0.6],
			['f-05', 0.5],
			['f-04', 0.4],
			['f-03', 0.3],
			['f-02', 0.2],
			['f-01', 0.1],
			['f-00', 0.05],
		];
		const findings = scored.map(([id, confidence]) => makeFinding({ id, confidence }));
		const markdown = healthReportToMarkdown(makeReport({ findings }), GENERATED_AT);
		expect(markdown.startsWith('# Health report')).toBe(true);
		expect(markdown).toContain('Connectivity');
		expect(markdown).toContain('0.85');
		expect(markdown).toContain('Link integrity');
		expect(markdown).toContain('0.9');
		expect(markdown).toContain('Structure');
		expect(markdown).toContain('0.75');
		expect(markdown).toContain('Freshness');
		expect(markdown).toContain('0.6');
		expect(markdown).toContain('Dense');
		expect(markdown).toContain('Nodes: 42');
		expect(markdown).toContain('Edges: 137');
		expect(markdown).toContain('Unresolved: 3');
		expect(markdown).toContain('Notes with facts: 40 of 42');
		expect(markdown).toContain(new Date(GENERATED_AT).toISOString());
		const topRows = tableRowsUnder(markdown, '## Top findings');
		expect(topRows).toHaveLength(10);
		const ids = topRows.map((line) => line.split('|')[2]?.trim());
		expect(ids).toEqual(['f-top', 'a-tie', 'b-tie', 'f-08', 'f-07', 'f-06', 'f-05', 'f-04', 'f-03', 'f-02']);
	});

	it('renders an unknown density band id as the raw id text', () => {
		const report = makeReport({
			health: { connectivity: 0.5, linkIntegrity: 0.5, structure: 0.5, freshness: 0.5, densityBand: 'warp-drive' },
		});
		const markdown = healthReportToMarkdown(report, GENERATED_AT);
		expect(markdown).toContain('warp-drive');
	});

	it('builds export content from report data only and still renders a hostile kind string as text', () => {
		const hostileKind = 'evil|kind\n<script>alert(1)</script>' as unknown as DetectorId;
		const report = makeReport({
			findings: [makeFinding({ id: 'hostile-kind', kind: hostileKind })],
		});
		const json = JSON.parse(findingsToJson(report, GENERATED_AT)) as { findings: Array<{ kind: string }> };
		expect(json.findings[0]?.kind).toBe(hostileKind);
		expect(Object.keys(json).sort()).toEqual(['factCoverage', 'findings', 'generatedAt', 'graph', 'health']);
		const markdown = findingsToMarkdown(report, GENERATED_AT);
		expect(markdown).toContain('evil\\|kind <script>alert(1)</script>');
		expect(findingsToCsv(report)).toContain('hostile-kind');
	});

	it('handles an empty report: CSV header only and headed Markdown with no finding rows', () => {
		const report = makeReport({ findings: [] });
		expect(parseCsv(findingsToCsv(report))).toEqual([
			['id', 'kind', 'confidence', 'notes', 'explanation', 'suggestionKind'],
		]);
		const markdown = findingsToMarkdown(report, GENERATED_AT);
		expect(tableRowsUnder(markdown, '## Findings')).toHaveLength(0);
		expect(JSON.parse(findingsToJson(report, GENERATED_AT)) as { findings: unknown[] }).toMatchObject({ findings: [] });
	});
});
