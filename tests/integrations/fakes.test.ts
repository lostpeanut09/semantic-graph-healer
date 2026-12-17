import { describe, expect, it } from 'vitest';
import { NativeMetadataSource } from '../../src/adapters/nativeMetadataSource';
import type { AnalysisReport } from '../../src/core/analysis/types';
import type { DetectionReport } from '../../src/core/detection/types';
import { createConfiguredApp } from '../conftest';
import { MOCK_VAULT_FILES } from '../fixtures/mockVault';
import { baselineReportPair, runReportPair } from './absenceHarness';
import {
	BREADCRUMBS_REVISION_MISMATCH,
	createAllFailureFakes,
	createBreadcrumbsFake,
	createDatacoreFake,
	createGarbagePayload,
	createHiddenVaultReaderFake,
	createSmartConnectionsFakeEnv,
	createSmartConnectionsFakePlugin,
	FAILURE_MODES,
	INTEGRATION_NAMES,
} from './fakes';

/**
 * Wave 0 scaffolding smoke test: the hostile fake ports, the structural
 * third-party plugin fixtures, the read-only hidden reader and the baseline
 * report-pair harness all exist and behave as every later Phase 12 plan assumes.
 */

describe('fake integration ports', () => {
	it('provides absent, throws, times-out and garbage variants for every adapter name', async () => {
		for (const name of INTEGRATION_NAMES) {
			const fakes = createAllFailureFakes(name);
			expect(Object.keys(fakes).sort()).toEqual([...FAILURE_MODES].sort());

			// absent: the probe reads false and a call degrades typed
			const absent = fakes.absent;
			expect(absent.isAvailable()).toBe(false);
			expect(absent.probeCount).toBe(1);
			expect(absent.call()).toEqual({
				kind: 'unavailable',
				adapter: name,
				detail: 'a plugin is absent',
			});

			// throws: sync throw from call(), rejected promise from callAsync()
			const throwing = fakes.throws;
			expect(throwing.isAvailable()).toBe(true);
			expect(() => throwing.call()).toThrow(`${name} fake surface threw synchronously`);
			await expect(throwing.callAsync()).rejects.toThrow(`${name} fake surface rejected`);
			expect(throwing.callCount).toBe(2);

			// times-out: the call returns a never-resolving deferred promise
			const timing = fakes['times-out'];
			expect(timing.isAvailable()).toBe(true);
			expect(timing.deferred).toBeDefined();
			const pending = timing.call() as Promise<unknown>;
			expect(pending).toBeInstanceOf(Promise);
			let settled = false;
			void pending.then(() => {
				settled = true;
			});
			await Promise.resolve();
			expect(settled).toBe(false);
			timing.deferred?.release('released');
			await expect(pending).resolves.toBe('released');
			expect(settled).toBe(true);

			// garbage: wrong shapes including null, non-objects, NaN/Infinity and oversized arrays
			const garbage = fakes.garbage;
			expect(garbage.isAvailable()).toBe(true);
			const payload = createGarbagePayload();
			expect(garbage.call()).toEqual(payload);
			expect(payload.nullValue).toBeNull();
			expect(payload.nonObjectArray).toContain(null);
			expect(Number.isNaN(payload.nanScores[0]?.score)).toBe(true);
			expect(Number.isNaN(payload.nanVector[0])).toBe(true);
			expect(payload.nanVector[1]).toBe(Number.POSITIVE_INFINITY);
			expect(payload.nanVector[2]).toBe(Number.NEGATIVE_INFINITY);
			expect(payload.oversizedVector.length).toBeGreaterThan(4_096);
			expect(payload.oversizedRows.length).toBeGreaterThan(256);
		}
	});

	it('records probe and call counts independently per fake', () => {
		const fakes = createAllFailureFakes('datacore');
		expect(fakes.absent.probeCount).toBe(0);
		expect(fakes.absent.callCount).toBe(0);
		fakes.absent.isAvailable();
		fakes.absent.isAvailable();
		fakes.absent.call();
		expect(fakes.absent.probeCount).toBe(2);
		expect(fakes.absent.callCount).toBe(1);
		expect(fakes.throws.callCount).toBe(0);
	});
});

describe('structural fake plugins', () => {
	it('exposes the Datacore 0.1.29 api surface and records calls', async () => {
		const datacore = createDatacoreFake();
		expect(datacore.manifest).toEqual({ id: 'datacore', name: 'Datacore', version: '0.1.29' });
		expect(typeof datacore.api.tryQuery).toBe('function');
		expect(typeof datacore.api.query).toBe('function');
		expect(typeof datacore.api.page).toBe('function');

		const page = datacore.api.page('notes/alpha.md');
		expect(datacore.pageCalls).toEqual(['notes/alpha.md']);
		expect(page).toMatchObject({ $path: 'notes/alpha.md', $name: 'alpha' });

		await expect(datacore.api.tryQuery('LIST FROM #tag', 10)).resolves.toEqual({
			successful: true,
			value: [],
		});
		expect(datacore.tryQueryCalls).toEqual([{ query: 'LIST FROM #tag', args: [10] }]);
		await expect(datacore.api.query('LIST')).resolves.toEqual({ successful: true, value: [] });
		expect(datacore.queryCalls).toEqual([{ query: 'LIST', args: [] }]);
	});

	it('exposes Breadcrumbs 4.23.0 fields, field groups and get_neighbours', () => {
		const breadcrumbs = createBreadcrumbsFake({
			edges: [
				{
					edgeType: 'up',
					sourcePath: 'notes/alpha.md',
					targetPath: 'notes/beta.md',
					explicit: false,
					round: 1,
				},
			],
		});
		expect(breadcrumbs.manifest.version).toBe('4.23.0');
		expect(breadcrumbs.api.fields.map((field) => field.label)).toEqual([
			'up',
			'down',
			'next',
			'prev',
			'same',
		]);
		expect(breadcrumbs.api.field_groups).toEqual([
			{ label: 'Directions', fields: ['up', 'down'] },
			{ label: 'Sequence', fields: ['next', 'prev'] },
		]);
		expect(typeof breadcrumbs.api.get_neighbours).toBe('function');
		expect(breadcrumbs.graph.has_node('notes/alpha.md')).toBe(true);
		expect(breadcrumbs.graph.has_node('notes/unknown.md')).toBe(false);
		const list = breadcrumbs.api.get_neighbours('notes/alpha.md');
		expect(breadcrumbs.api.calls).toEqual(['notes/alpha.md']);
		const edges = list?.get_edges() ?? [];
		expect(edges).toHaveLength(1);
		expect(list?.to_array()).toHaveLength(1);
		expect(list?.first()?.edge_type).toBe('up');
		expect([...(list?.group_by_type().keys() ?? [])]).toEqual(['up']);
	});

	it('throws the exact Breadcrumbs revision mismatch only after the graph revision is bumped', () => {
		const breadcrumbs = createBreadcrumbsFake({
			edges: [
				{ edgeType: 'down', sourcePath: 'notes/beta.md', targetPath: 'notes/alpha.md' },
			],
		});
		const graph = breadcrumbs.graph;
		const list = breadcrumbs.api.get_neighbours('notes/beta.md');
		const edge = list?.get_edges()[0];
		expect(edge).toBeDefined();
		if (edge === undefined) return;

		// Before any bump every accessor reads cleanly.
		expect(edge.edge_type).toBe('down');
		expect(edge.source_path(graph)).toBe('notes/beta.md');
		expect(edge.target_path(graph)).toBe('notes/alpha.md');
		expect(edge.explicit(graph)).toBe(true);
		expect(edge.round(graph)).toBe(0);

		graph.bumpRevision();
		expect(() => edge.edge_type).toThrow(BREADCRUMBS_REVISION_MISMATCH);
		expect(() => edge.target_path(graph)).toThrow('Revision mismatch');
		expect(() => list?.get_edges()).toThrow(BREADCRUMBS_REVISION_MISMATCH);

		// A fresh neighbour read captures the new revision and works again.
		const fresh = breadcrumbs.api.get_neighbours('notes/beta.md')?.get_edges() ?? [];
		expect(fresh[0]?.target_path(graph)).toBe('notes/alpha.md');
	});

	it('exposes the Smart Connections env surface with all five callable shapes', async () => {
		const env = createSmartConnectionsFakeEnv({
			items: { 'notes/alpha.md': [0.25, 0.5] },
		});
		const sources = env.smart_sources;
		expect(env.loaded).toBe(true);
		expect(typeof sources.find_connections).toBe('function');
		expect(typeof sources.search).toBe('function');
		expect(typeof sources.find).toBe('function');
		expect(typeof sources.top_k).toBe('function');
		expect(typeof sources.embeddings.top_k).toBe('function');
		await expect(sources.find_connections('notes/alpha.md', { limit: 5 })).resolves.toEqual([]);
		await expect(sources.search('notes/alpha.md', { limit: 5 })).resolves.toEqual([]);
		await expect(sources.find({ query: 'notes/alpha.md' })).resolves.toEqual([]);
		await expect(sources.top_k({ vec: [0.25, 0.5], k: 3 })).resolves.toEqual([]);
		await expect(sources.embeddings.top_k({ vec: [0.25, 0.5], k: 3 })).resolves.toEqual([]);
		expect(env.calls.map((call) => call.method)).toEqual([
			'find_connections',
			'search',
			'find',
			'top_k',
			'embeddings.top_k',
		]);
		expect(sources.items['notes/alpha.md']?.vec).toEqual([0.25, 0.5]);

		const plugin = createSmartConnectionsFakePlugin();
		expect(plugin.manifest.version).toBe('4.7.2');
		expect(typeof plugin.env.smart_sources.find_connections).toBe('function');
	});
});

describe('fake HiddenVaultReader', () => {
	it('records only read calls and exposes no write/mkdir/remove method', async () => {
		const reader = createHiddenVaultReaderFake({
			files: {
				'.smart-env/multi/notes_alpha.md.ajson': '{"path":"notes/alpha.md"}',
				'.smart-env/multi/oversized.ajson': { content: '{}', size: 1_048_577 },
			},
		});

		expect('write' in reader).toBe(false);
		expect('mkdir' in reader).toBe(false);
		expect('remove' in reader).toBe(false);
		expect(reader).not.toHaveProperty('write');
		expect(
			Object.getOwnPropertyNames(Object.getPrototypeOf(reader) as object).sort(),
		).toEqual(['constructor', 'exists', 'list', 'read', 'stat']);

		await expect(reader.exists('.smart-env/multi/notes_alpha.md.ajson')).resolves.toBe(true);
		await expect(reader.exists('.smart-env/missing.ajson')).resolves.toBe(false);
		await expect(reader.stat('.smart-env/multi/oversized.ajson')).resolves.toEqual({
			size: 1_048_577,
		});
		await expect(reader.stat('.smart-env/missing.ajson')).resolves.toBeNull();
		await expect(reader.list('.smart-env/multi')).resolves.toEqual({
			files: [
				'.smart-env/multi/notes_alpha.md.ajson',
				'.smart-env/multi/oversized.ajson',
			],
			folders: [],
		});
		await expect(reader.read('.smart-env/multi/notes_alpha.md.ajson')).resolves.toContain(
			'notes/alpha.md',
		);

		expect(reader.calls.map((call) => call.method)).toEqual([
			'exists',
			'exists',
			'stat',
			'stat',
			'list',
			'read',
		]);
		expect(
			reader.calls.every((call) => ['exists', 'stat', 'list', 'read'].includes(call.method)),
		).toBe(true);
	});
});

describe('baseline report-pair harness', () => {
	it('resolves non-empty JSON-round-trippable DetectionReport and AnalysisReport pairs', async () => {
		const baseline = await baselineReportPair();
		const app = createConfiguredApp(MOCK_VAULT_FILES);
		const source = new NativeMetadataSource(app);
		const withSource = await runReportPair(source);

		expect(baseline.detection.findings.length).toBeGreaterThan(0);
		expect(baseline.detection.metrics.length).toBeGreaterThan(0);
		expect(Object.keys(baseline.detection).length).toBeGreaterThan(0);
		expect(baseline.analysis.metrics.length).toBeGreaterThan(0);
		expect(baseline.analysis.summary.notes).toBeGreaterThan(0);
		expect(Object.keys(baseline.analysis).length).toBeGreaterThan(0);

		expect(JSON.parse(JSON.stringify(baseline.detection)) as DetectionReport).toEqual(
			baseline.detection,
		);
		expect(JSON.parse(JSON.stringify(baseline.analysis)) as AnalysisReport).toEqual(
			baseline.analysis,
		);
		expect(withSource).toEqual(baseline);
	});
});
