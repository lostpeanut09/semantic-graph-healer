import { describe, expect, it } from 'vitest';
import {
	analysisOptionsSchema,
	analysisReportSchema,
	detectionOptionsSchema,
	detectionReportSchema,
	graphDeltaSchema,
	graphStatsSchema,
	noteFactsSchema,
	parseWorkerRequest,
	parseWorkerResponse,
	WORKER_PROTOCOL_VERSION,
} from '../../src/workers/workerProtocol';
import type { AnalysisReport } from '../../src/core/analysis/types';
import type { DetectionReport } from '../../src/core/detection/types';
import type { NoteFacts } from '../../src/model/noteFacts';
import type { TypedEdge } from '../../src/model/graph';

const edge: TypedEdge = {
	source: 'a.md',
	target: 'b.md',
	kind: 'explicit',
	confidence: 1,
	linktext: 'b',
	provenance: 'body',
	resolved: true,
};

const delta = { upserts: [{ path: 'a.md', edges: [edge] }], deletes: [] };

const facts: NoteFacts = {
	path: 'a.md',
	name: 'a',
	folder: '',
	tags: ['topic'],
	headings: [],
	frontmatter: { multiValueKeys: [{ key: 'aliases', values: ['A'] }], scalars: { title: 'A' } },
	mtime: 42,
};

const report: DetectionReport = {
	findings: [
		{
			id: 'orphan:a.md',
			kind: 'orphan',
			confidence: 0.9,
			notes: ['a.md'],
			explanation: 'This note has no resolved links to or from another note.',
			suggestion: { kind: 'reconnect-orphan', payload: { note: 'a.md' } },
		},
	],
	health: { connectivity: 0.5, linkIntegrity: 1, structure: 0.75, freshness: 1, densityBand: 'sparse' },
	metrics: [{ path: 'a.md', inDegree: 0, outDegree: 0, degree: 0, community: null }],
	summary: {
		notes: 1,
		edges: 0,
		unresolved: 0,
		maxInDegree: 0,
		maxOutDegree: 0,
		communityCount: 0,
		density: 0,
		densityBand: 'sparse',
	},
	canvas: { canvases: 0, parsed: 0, skipped: [], danglingEdges: 0, findings: [] },
	generatedAt: 1234,
	graph: { nodes: 1, edges: 0, unresolved: 0 },
	factCoverage: { notesWithFacts: 1, totalNotes: 1 },
	detectorErrors: [],
};

const analysisReport: AnalysisReport = {
	summary: {
		notes: 2,
		edges: 1,
		density: 0.5,
		densityBand: 'hyperlinked',
		authorityCount: 1,
		pageRankMethod: 'power-iteration',
		betweennessMethod: 'exact',
		clusteringGlobal: 0.5,
		generatedAt: 99,
	},
	authorities: [{ path: 'a.md', score: 1, rank: 1 }],
	metrics: [
		{
			path: 'a.md',
			inDegree: 0,
			outDegree: 1,
			degree: 1,
			community: null,
			pageRank: 1,
			betweenness: 0.5,
		},
	],
	centrality: [{ path: 'a.md', betweenness: 0.5, closenessHarmonic: 0.25 }],
	clustering: [{ path: 'a.md', local: 0.5, triangles: 1 }],
	cocitation: [{ path: 'a.md', partners: [{ path: 'b.md', score: 2 }], maxScore: 2 }],
	similarities: [{ path: 'a.md', partners: [{ path: 'b.md', score: 0.5 }] }],
	predictions: [
		{
			path: 'a.md',
			candidates: [
				{ path: 'b.md', jaccard: 0.5, adamicAdar: 1, resourceAllocation: 0.5, blended: 0.65 },
			],
		},
	],
	mocSuggestions: [
		{
			community: 0,
			members: ['a.md', 'b.md'],
			totalMembers: 5,
			suggestedTitle: 'MOC - projects',
			score: 0.4,
			suggestion: {
				kind: 'create-moc',
				payload: { community: 0, title: 'MOC - projects', members: ['a.md', 'b.md'] },
			},
		},
	],
	truncated: {
		authorities: false,
		centrality: false,
		clustering: false,
		cocitation: false,
		mocSuggestions: false,
		predictions: false,
		similarities: false,
		metrics: false,
	},
};

describe('worker protocol schemas', () => {
	it('exports a versioned protocol', () => {
		expect(WORKER_PROTOCOL_VERSION).toBe(3);
	});

	it('accepts a well-formed graph delta', () => {
		expect(graphDeltaSchema.safeParse(delta).success).toBe(true);
	});

	it('accepts well-formed graph stats', () => {
		expect(graphStatsSchema.safeParse({ nodes: 1, edges: 1, unresolved: 0 }).success).toBe(true);
	});

	it('accepts well-formed note facts', () => {
		expect(noteFactsSchema.safeParse(facts).success).toBe(true);
	});

	it('rejects a note fact without a path', () => {
		const pathless = {
			name: 'a',
			folder: '',
			tags: [],
			frontmatter: { multiValueKeys: [], scalars: {} },
			mtime: 1,
		};
		expect(noteFactsSchema.safeParse(pathless).success).toBe(false);
	});

	it('accepts a detection options object with every field optional', () => {
		expect(detectionOptionsSchema.safeParse({}).success).toBe(true);
		expect(detectionOptionsSchema.safeParse({ cycleScope: 'folder', now: 5 }).success).toBe(true);
	});

	it('rejects an unknown detection option value', () => {
		expect(detectionOptionsSchema.safeParse({ cycleScope: 'galaxy' }).success).toBe(false);
	});

	it('accepts a complete detection report', () => {
		expect(detectionReportSchema.safeParse(report).success).toBe(true);
	});

	it('rejects a detection report whose finding is malformed', () => {
		const broken = {
			...report,
			findings: [{ ...report.findings[0], confidence: 'high' }],
		};
		expect(detectionReportSchema.safeParse(broken).success).toBe(false);
	});

	it('accepts an analysis options object with every field optional', () => {
		expect(analysisOptionsSchema.safeParse({}).success).toBe(true);
		expect(analysisOptionsSchema.safeParse({ pageRankDamping: 0.5, now: 5 }).success).toBe(true);
	});

	it('accepts a complete analysis report', () => {
		expect(analysisReportSchema.safeParse(analysisReport).success).toBe(true);
	});

	it('rejects an analysis report with a missing summary key', () => {
		const summary: Record<string, unknown> = { ...analysisReport.summary };
		delete summary.densityBand;
		expect(analysisReportSchema.safeParse({ ...analysisReport, summary }).success).toBe(false);
	});

	it('rejects an analysis report with a string where a number belongs', () => {
		const broken = { ...analysisReport, summary: { ...analysisReport.summary, notes: 'two' } };
		expect(analysisReportSchema.safeParse(broken).success).toBe(false);
	});

	it('rejects an analysis report without the global clustering coefficient', () => {
		const summary: Record<string, unknown> = { ...analysisReport.summary };
		delete summary.clusteringGlobal;
		expect(analysisReportSchema.safeParse({ ...analysisReport, summary }).success).toBe(false);
	});

	it('rejects a co-citation partner whose score is a string', () => {
		const cocitation = [
			{ ...analysisReport.cocitation[0], partners: [{ path: 'b.md', score: 'high' }] },
		];
		expect(analysisReportSchema.safeParse({ ...analysisReport, cocitation }).success).toBe(false);
	});

	it('rejects a similarity record whose score is a string', () => {
		const similarities = [
			{ ...analysisReport.similarities[0], partners: [{ path: 'b.md', score: 'high' }] },
		];
		expect(analysisReportSchema.safeParse({ ...analysisReport, similarities }).success).toBe(false);
	});

	it('rejects a prediction candidate whose blend is a string', () => {
		const first = analysisReport.predictions[0]!;
		const predictions = [
			{ ...first, candidates: [{ ...first.candidates[0], blended: 'high' }] },
		];
		expect(analysisReportSchema.safeParse({ ...analysisReport, predictions }).success).toBe(false);
	});

	it('accepts a MOC suggestion carrying the create-moc kind', () => {
		const [moc] = analysisReport.mocSuggestions;
		expect(moc!.suggestion.kind).toBe('create-moc');
		expect(analysisReportSchema.safeParse(analysisReport).success).toBe(true);
	});

	it('rejects a MOC suggestion without a suggested title', () => {
		const { suggestedTitle: _title, ...incomplete } = analysisReport.mocSuggestions[0]!;
		expect(
			analysisReportSchema.safeParse({ ...analysisReport, mocSuggestions: [incomplete] }).success,
		).toBe(false);
	});

	it('rejects an unknown report field instead of stripping it', () => {
		// z.object would accept all three and silently delete the extra key.
		expect(analysisReportSchema.safeParse({ ...analysisReport, smuggled: 1 }).success).toBe(false);
		const [centrality] = analysisReport.centrality;
		expect(
			analysisReportSchema.safeParse({
				...analysisReport,
				centrality: [{ ...centrality, smuggled: 1 }],
			}).success,
		).toBe(false);
		expect(detectionReportSchema.safeParse({ ...report, smuggled: 1 }).success).toBe(false);
	});
});

describe('analysis report plain-data contract', () => {
	it('round-trips through structuredClone deep-equal and stays schema-valid', () => {
		const clone = structuredClone(analysisReport);
		expect(clone).toEqual(analysisReport);
		expect(analysisReportSchema.safeParse(clone).success).toBe(true);
	});

	it('rejects a Map where a list belongs, without throwing', () => {
		const withMap = {
			...analysisReport,
			authorities: new Map([['a.md', { path: 'a.md', score: 1, rank: 1 }]]),
		};
		expect(analysisReportSchema.safeParse(withMap).success).toBe(false);
	});

	it('rejects a function where a score belongs, without throwing', () => {
		const first = analysisReport.predictions[0]!;
		const withFunction = {
			...analysisReport,
			predictions: [{ ...first, candidates: [{ ...first.candidates[0], blended: () => 1 }] }],
		};
		expect(analysisReportSchema.safeParse(withFunction).success).toBe(false);
	});

	it('accepts a partial truncated record with fewer rows than its flag implies', () => {
		const partial = { ...analysisReport, predictions: [], truncated: { predictions: true } };
		expect(analysisReportSchema.safeParse(partial).success).toBe(true);
	});
});

describe('parseWorkerRequest', () => {
	it('parses a valid ping request', () => {
		expect(parseWorkerRequest({ id: 7, kind: 'ping', payload: null })).toEqual({
			ok: true,
			value: { id: 7, kind: 'ping', payload: null },
		});
	});

	it('parses a valid stats request with an absent payload', () => {
		const result = parseWorkerRequest({ id: 8, kind: 'stats' });
		expect(result).toEqual({ ok: true, value: { id: 8, kind: 'stats', payload: null } });
	});

	it('parses a valid apply request carrying the validated delta', () => {
		const result = parseWorkerRequest({ id: 2, kind: 'apply', payload: delta });
		expect(result.ok).toBe(true);
		if (!result.ok || result.value.kind !== 'apply') {
			throw new Error('expected a parsed apply request');
		}
		expect(result.value.payload.upserts).toHaveLength(1);
		expect(result.value.payload.upserts[0]?.path).toBe('a.md');
	});

	it('still parses a v1-shaped apply request (the v2 union is additive)', () => {
		const result = parseWorkerRequest({ id: 3, kind: 'apply', payload: delta });
		expect(result.ok).toBe(true);
	});

	it('parses a facts request carrying valid facts', () => {
		const result = parseWorkerRequest({ id: 5, kind: 'facts', payload: { notes: [facts] } });
		expect(result.ok).toBe(true);
		if (!result.ok || result.value.kind !== 'facts') {
			throw new Error('expected a parsed facts request');
		}
		expect(result.value.payload.notes).toHaveLength(1);
		expect(result.value.payload.notes[0]?.path).toBe('a.md');
	});

	it('rejects a facts request whose note is missing its path', () => {
		const result = parseWorkerRequest({
			id: 5,
			kind: 'facts',
			payload: { notes: [{ tags: [], mtime: 1 }] },
		});
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error.kind).toBe('parse');
	});

	it('parses a detect request with an empty options object', () => {
		const result = parseWorkerRequest({ id: 6, kind: 'detect', payload: { options: {} } });
		expect(result.ok).toBe(true);
		if (!result.ok || result.value.kind !== 'detect') {
			throw new Error('expected a parsed detect request');
		}
		expect(result.value.payload.options).toEqual({});
	});

	it('parses a detect request carrying options values', () => {
		const result = parseWorkerRequest({
			id: 6,
			kind: 'detect',
			payload: { options: { cycleScope: 'folder', now: 9 } },
		});
		expect(result.ok).toBe(true);
		if (!result.ok || result.value.kind !== 'detect') {
			throw new Error('expected a parsed detect request');
		}
		expect(result.value.payload.options).toEqual({ cycleScope: 'folder', now: 9 });
	});

	it('rejects a detect request with a non-object payload', () => {
		const result = parseWorkerRequest({ id: 6, kind: 'detect', payload: 'now' });
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error.kind).toBe('parse');
	});

	it('rejects a detect request whose options are explicitly null (IN-05)', () => {
		const result = parseWorkerRequest({ id: 6, kind: 'detect', payload: { options: null } });
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error.kind).toBe('parse');
	});

	it('parses an analyze request with an empty options object', () => {
		const result = parseWorkerRequest({ id: 1, kind: 'analyze', payload: { options: {} } });
		expect(result.ok).toBe(true);
		if (!result.ok || result.value.kind !== 'analyze') {
			throw new Error('expected a parsed analyze request');
		}
		expect(result.value.payload.options).toEqual({});
	});

	it('rejects an analyze request with a non-numeric option', () => {
		const result = parseWorkerRequest({
			id: 1,
			kind: 'analyze',
			payload: { options: { pageRankDamping: 'high' } },
		});
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error.kind).toBe('parse');
	});

	it('rejects a non-number id', () => {
		const result = parseWorkerRequest({ id: '1', kind: 'ping', payload: null });
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error.kind).toBe('parse');
	});

	it('rejects an unknown request kind', () => {
		const result = parseWorkerRequest({ id: 1, kind: 'explode', payload: null });
		expect(result.ok).toBe(false);
	});

	it('rejects a ping with a non-null payload', () => {
		const result = parseWorkerRequest({ id: 1, kind: 'ping', payload: { sneaky: true } });
		expect(result.ok).toBe(false);
	});

	it('rejects an apply payload whose edge confidence is out of bounds', () => {
		// T-04-05 firing negative control: confidence is bounded at the boundary.
		const result = parseWorkerRequest({
			id: 1,
			kind: 'apply',
			payload: { upserts: [{ path: 'a.md', edges: [{ ...edge, confidence: 2 }] }], deletes: [] },
		});
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error.kind).toBe('parse');
	});

	it('rejects a malformed request envelope', () => {
		const result = parseWorkerRequest({ kind: 'stats', payload: null });
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error.kind).toBe('parse');
	});
});

describe('parseWorkerResponse', () => {
	it('parses an ok response carrying stats', () => {
		const stats = { nodes: 2, edges: 3, unresolved: 1 };
		expect(parseWorkerResponse({ id: 3, kind: 'ok', stats })).toEqual({
			ok: true,
			value: { id: 3, kind: 'ok', stats },
		});
	});

	it('rejects an ok response without stats', () => {
		const result = parseWorkerResponse({ id: 3, kind: 'ok' });
		expect(result.ok).toBe(false);
	});

	it('parses a detected response carrying a complete report', () => {
		expect(parseWorkerResponse({ id: 9, kind: 'detected', report })).toEqual({
			ok: true,
			value: { id: 9, kind: 'detected', report },
		});
	});

	it('rejects a detected response without a report', () => {
		const result = parseWorkerResponse({ id: 9, kind: 'detected' });
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error.kind).toBe('parse');
		if (result.error.kind !== 'parse') return;
		expect(result.error.issues).toContain('detected response requires report');
	});

	it('rejects a detected response whose report is malformed', () => {
		const result = parseWorkerResponse({
			id: 9,
			kind: 'detected',
			report: { ...report, graph: 'many' },
		});
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error.kind).toBe('parse');
	});

	it('parses an analyzed response carrying a complete report', () => {
		expect(parseWorkerResponse({ id: 11, kind: 'analyzed', report: analysisReport })).toEqual({
			ok: true,
			value: { id: 11, kind: 'analyzed', report: analysisReport },
		});
	});

	it('rejects an analyzed response whose report lacks a summary key', () => {
		const summary: Record<string, unknown> = { ...analysisReport.summary };
		delete summary.densityBand;
		const result = parseWorkerResponse({
			id: 11,
			kind: 'analyzed',
			report: { ...analysisReport, summary },
		});
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error.kind).toBe('parse');
	});

	it('parses an error response carrying a message', () => {
		const result = parseWorkerResponse({
			id: 4,
			kind: 'error',
			error: { kind: 'vault', message: 'boom' },
		});
		expect(result).toEqual({
			ok: true,
			value: { id: 4, kind: 'error', error: { kind: 'vault', message: 'boom' } },
		});
	});

	it('rejects an error response without a message', () => {
		const result = parseWorkerResponse({ id: 4, kind: 'error', error: { kind: 'vault' } });
		expect(result.ok).toBe(false);
	});

	it('rejects a malformed envelope', () => {
		const result = parseWorkerResponse({ kind: 'ok', stats: { nodes: 0, edges: 0, unresolved: 0 } });
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(result.error.kind).toBe('parse');
	});
});
