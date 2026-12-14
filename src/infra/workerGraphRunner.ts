/**
 * The GraphRunner port over the worker host: callers see Result<GraphStats> or
 * Result<DetectionReport>, never the worker protocol. A host rejection (dispose,
 * worker error) becomes a typed vault error instead of a throw.
 */
import type { AnalysisOptions, AnalysisReport } from '../core/analysis/types';
import type { DetectionOptions, DetectionReport } from '../core/detection/types';
import { err, ok, toGraphError, type GraphError, type Result } from '../model/errors';
import type { NoteFacts } from '../model/noteFacts';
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
		return this.runStats({ kind: 'apply', payload: delta });
	}

	stats(): Promise<Result<GraphStats>> {
		return this.runStats({ kind: 'stats', payload: null });
	}

	applyFacts(notes: readonly NoteFacts[]): Promise<Result<GraphStats>> {
		return this.runStats({ kind: 'facts', payload: { notes: [...notes] } });
	}

	detect(options?: DetectionOptions): Promise<Result<DetectionReport>> {
		return this.runDetect({ kind: 'detect', payload: { options: options ?? {} } });
	}

	analyze(options?: AnalysisOptions): Promise<Result<AnalysisReport>> {
		return this.runAnalyze({ kind: 'analyze', payload: { options: options ?? {} } });
	}

	dispose(): void {
		this.host.dispose();
	}

	/** One round-trip with a host rejection mapped to a typed error. */
	private async request(request: WorkerRequestInput): Promise<Result<ParsedResponse, GraphError>> {
		try {
			return ok(await this.host.request(request));
		} catch (cause) {
			return err(toWorkerError(cause));
		}
	}

	private async runStats(request: WorkerRequestInput): Promise<Result<GraphStats>> {
		const response = await this.request(request);
		if (!response.ok) return response;
		const parsed = response.value;
		if (parsed.kind === 'ok') return ok(parsed.stats);
		if (parsed.kind === 'error') return err(parsed.error);
		return err({ kind: 'vault', message: 'unexpected detected response' });
	}

	private async runDetect(request: WorkerRequestInput): Promise<Result<DetectionReport>> {
		const response = await this.request(request);
		if (!response.ok) return response;
		const parsed = response.value;
		if (parsed.kind === 'detected') return ok(parsed.report);
		if (parsed.kind === 'error') return err(parsed.error);
		return err({ kind: 'vault', message: 'unexpected stats response' });
	}

	private async runAnalyze(request: WorkerRequestInput): Promise<Result<AnalysisReport>> {
		const response = await this.request(request);
		if (!response.ok) return response;
		const parsed = response.value;
		if (parsed.kind === 'analyzed') return ok(parsed.report);
		if (parsed.kind === 'error') return err(parsed.error);
		return err({ kind: 'vault', message: 'unexpected non-analysis response' });
	}
}
