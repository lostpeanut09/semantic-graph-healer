import { describe, expect, it, vi } from 'vitest';
import { err, ok, toGraphError, withErrorBoundary } from '../../src/model/errors';

describe('error boundary', () => {
	describe('withErrorBoundary', () => {
		it('returns ok(value) on success and never calls the mapper', () => {
			const mapError = vi.fn();

			const result = withErrorBoundary(() => 42, mapError);

			expect(result).toEqual(ok(42));
			expect(mapError).not.toHaveBeenCalled();
		});

		it('maps a thrown Error through the default toGraphError', () => {
			const result = withErrorBoundary(() => {
				throw new Error('boom');
			});

			expect(result).toEqual(err({ kind: 'vault', message: 'boom' }));
		});

		it('maps thrown non-Errors to a GraphError with a finite message', () => {
			for (const thrown of ['boom', 42, null, undefined, { code: 'E_X' }] as unknown[]) {
				const result = withErrorBoundary(() => {
					throw thrown;
				});

				expect(result.ok).toBe(false);
				if (result.ok) throw new Error('expected a failure');
				expect(result.error.kind).toBe('vault');
				if (result.error.kind === 'vault') {
					expect(typeof result.error.message).toBe('string');
					expect(result.error.message.length).toBeGreaterThan(0);
				}
			}
		});

		it('gives a custom mapper the original thrown value untouched', () => {
			const thrown = { code: 'E_X' };
			const mapError = vi.fn(() => ({ kind: 'parse' as const, path: 'x', issues: [] }));

			const result = withErrorBoundary(() => {
				// eslint-disable-next-line @typescript-eslint/only-throw-error -- a non-Error throw is the behavior under test
				throw thrown;
			}, mapError);

			expect(mapError).toHaveBeenCalledWith(thrown);
			expect(result).toEqual(err({ kind: 'parse', path: 'x', issues: [] }));
		});

		it('never rethrows for Error and non-Error throws', () => {
			expect(() =>
				withErrorBoundary(() => {
					throw new Error('x');
				}),
			).not.toThrow();
			expect(() =>
				withErrorBoundary(() => {
					// eslint-disable-next-line @typescript-eslint/only-throw-error -- a non-Error throw is the behavior under test
					throw 'x';
				}),
			).not.toThrow();
		});
	});

	describe('toGraphError', () => {
		it('keeps an Error message', () => {
			expect(toGraphError(new Error('boom'))).toEqual({ kind: 'vault', message: 'boom' });
		});

		it('uses a thrown string as the message', () => {
			expect(toGraphError('boom')).toEqual({ kind: 'vault', message: 'boom' });
		});

		it('falls back to a fixed message for other values', () => {
			for (const cause of [null, undefined, 42, { code: 'E_X' }] as unknown[]) {
				expect(toGraphError(cause)).toEqual({ kind: 'vault', message: 'Unknown error' });
			}
		});

		it('never throws for a revoked proxy or a throwing message getter', () => {
			const revoked = Proxy.revocable({}, {});
			revoked.revoke();
			const hostileGetter = new Error('x');
			Object.defineProperty(hostileGetter, 'message', {
				get: () => {
					throw new Error('hostile getter');
				},
			});
			for (const cause of [revoked.proxy, hostileGetter] as unknown[]) {
				expect(toGraphError(cause)).toEqual({ kind: 'vault', message: 'Unknown error' });
			}
		});
	});
});
