/**
 * The GraphRunner port over the worker host: callers see Result<GraphStats>,
 * never the worker protocol. A host rejection (dispose, worker error) becomes
 * a typed vault error instead of a throw.
 */
import { err, ok, toGraphError, type GraphError, type Result } from '../model/errors';
import type { GraphDelta, GraphRunner, GraphStats } from '../ports/graphEngine';
import type { ParsedResponse } from '../workers/workerProtocol';
import type { WorkerHost, WorkerRequestInput } from './workerHost';

/** Keeps a GraphError that already crossed the boundary instead of flattening it to 'Unknown error'. */
function toWorkerError(cause: unknown): GraphError {
	if (typeof cause === 'object' && cause !== null && 'kind' in cause) {
		return cause as GraphError;
	}
	return toGraphError(cause);
}

/** The GraphRunner port over WorkerHost: Result-typed graph operations, never protocol details. */
export class WorkerGraphRunner implements GraphRunner {
	constructor(private readonly host: WorkerHost) {}

	applyDelta(delta: GraphDelta): Promise<Result<GraphStats>> {
		return this.run({ kind: 'apply', payload: delta });
	}

	stats(): Promise<Result<GraphStats>> {
		return this.run({ kind: 'stats', payload: null });
	}

	dispose(): void {
		this.host.dispose();
	}

	private async run(request: WorkerRequestInput): Promise<Result<GraphStats>> {
		let response: ParsedResponse;
		try {
			response = await this.host.request(request);
		} catch (cause) {
			return err(toWorkerError(cause));
		}
		if (response.kind === 'ok') return ok(response.stats);
		if (response.kind === 'error') return err(response.error);
		// Unreachable for a stats/apply request; the detected response is mapped in detect().
		return err({ kind: 'vault', message: 'unexpected detected response' });
	}
}
