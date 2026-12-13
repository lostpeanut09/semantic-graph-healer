import { App, Notice } from 'obsidian';
import { describe, expect, it, vi } from 'vitest';
import { buildCommands, buildDetectionCommand } from '../src/commands';
import { CapabilityMatrix } from '../src/services/capabilityMatrix';
import { createConfiguredApp } from './conftest';

/**
 * The public `obsidian.d.ts` has no `App.plugins`; the mock's registry lives behind the same
 * `@unofficial` key the production module reaches through one cast (Pitfall P7).
 */
interface PluginsMock {
	registerPlugin__(id: string, plugin: unknown): void;
}
const pluginsOf = (app: App): PluginsMock => (app as unknown as { plugins: PluginsMock }).plugins;

const installed = (id: string, extra: { api?: unknown } = {}) => ({
	manifest: { id, name: id, version: '1.0.0' },
	...extra,
});

/** Invoke the one registered diagnostics command through an injected notifier. */
const invokeDiagnostics = (matrix: CapabilityMatrix, notify: (message: string) => void): void => {
	const command = buildCommands(matrix, notify).find((cmd) => cmd.id === 'sgl-run-diagnostics');
	expect(command).toBeDefined();
	command?.callback?.();
};

type NoticeHook = { constructor__(message: DocumentFragment | string, duration?: number): void };
const noticeSpy = () => vi.spyOn(Notice.prototype as unknown as NoticeHook, 'constructor__');

describe('buildCommands', () => {
	describe('diagnostics command', () => {
		it('shows a capability summary when every dependency is missing', () => {
			const matrix = new CapabilityMatrix(createConfiguredApp());
			matrix.evaluate();
			const notify = vi.fn();

			invokeDiagnostics(matrix, notify);

			expect(notify).toHaveBeenCalledTimes(1);
			const message = notify.mock.calls[0]?.[0] as string;
			expect(message.startsWith('Semantic Graph Healer: ')).toBe(true);
			expect(message).toContain('0/4 optional dependencies ready');
			expect(message).toContain('Install datacore to enable advanced queries');
		});

		it('counts an api-ready dependency and drops its missing label', () => {
			const app = createConfiguredApp();
			pluginsOf(app).registerPlugin__('datacore', installed('datacore', { api: {} }));
			const matrix = new CapabilityMatrix(app);
			matrix.evaluate();
			const notify = vi.fn();

			invokeDiagnostics(matrix, notify);

			const message = notify.mock.calls[0]?.[0] as string;
			expect(message).toContain('1/4 optional dependencies ready');
			expect(message).not.toContain('datacore');
		});

		it('constructs an Obsidian Notice through the default notifier', () => {
			const spy = noticeSpy();
			const matrix = new CapabilityMatrix(createConfiguredApp());
			matrix.evaluate();

			const command = buildCommands(matrix).find((cmd) => cmd.id === 'sgl-run-diagnostics');
			command?.callback?.();

			expect(spy).toHaveBeenCalledTimes(1);
			expect((spy.mock.calls[0]?.[0] as string).startsWith('Semantic Graph Healer: ')).toBe(true);
			vi.restoreAllMocks();
		});

		it('shows an error Notice instead of throwing when the summary fails', () => {
			const matrix = {
				summary: () => {
					throw new Error('boom');
				},
			} as unknown as CapabilityMatrix;
			const notify = vi.fn();

			expect(() => invokeDiagnostics(matrix, notify)).not.toThrow();

			expect(notify).toHaveBeenCalledTimes(1);
			const message = notify.mock.calls[0]?.[0] as string;
			expect(message.startsWith('Semantic Graph Healer: ')).toBe(true);
			expect(message).toContain('diagnostics failed (vault)');
			expect(message).toContain('boom');
		});
	});

	describe('detection command', () => {
		it('registers the detection command with its documented id and name', () => {
			const command = buildDetectionCommand(async () => 'done', vi.fn());

			expect(command.id).toBe('sgh-run-detection');
			expect(command.name).toBe('Run detection (full pass)');
		});

		it('notifies the summary a successful run returns', async () => {
			const notify = vi.fn();
			const command = buildDetectionCommand(async () => 'Detection: 3 findings across 5 notes', notify);

			command.callback?.();

			await vi.waitFor(() =>
				expect(notify).toHaveBeenCalledWith('Detection: 3 findings across 5 notes'),
			);
		});

		it('notifies a failure line instead of throwing when the run rejects', async () => {
			const notify = vi.fn();
			const command = buildDetectionCommand(async () => {
				throw new Error('worker died');
			}, notify);

			expect(() => {
				command.callback?.();
			}).not.toThrow();

			await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(1));
			const message = notify.mock.calls[0]?.[0] as string;
			expect(message).toContain('detection failed');
			expect(message).toContain('worker died');
		});

		it('surfaces the not-ready message when the pipeline has not started', async () => {
			const notify = vi.fn();
			const command = buildDetectionCommand(async () => 'Detection is not ready yet', notify);

			command.callback?.();

			await vi.waitFor(() => expect(notify).toHaveBeenCalledWith('Detection is not ready yet'));
		});
	});
});
