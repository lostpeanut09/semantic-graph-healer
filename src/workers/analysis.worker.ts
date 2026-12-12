/**
 * The analysis worker entry. It runs inside an inline Blob worker, so it must
 * never import `obsidian` (enforced by scripts/inlineWorkerPlugin.mjs) and stays
 * dependency-free so its inlined text fits the bundle budget (research A4).
 */
import { toGraphError } from '../model/errors';
import { createAnalysisState, handleRequest } from './analysisCore';
import type { ParsedRequest } from './workerProtocol';

// The WebWorker lib is not in tsconfig's `lib`; declare the slice we use.
interface WorkerScope {
	onmessage: ((event: MessageEvent) => void) | null;
	postMessage: (message: unknown, transfer?: Transferable[]) => void;
}

const WORKER_NAME = 'sgh-analysis-worker';

const scope = self as unknown as WorkerScope;
const state = createAnalysisState();

/** Serializes any thrown value into the protocol's error envelope. */
function errorEnvelope(id: number, cause: unknown): {
	id: number;
	kind: 'error';
	error: { kind: 'vault'; message: string };
} {
	const error = toGraphError(cause);
	const message = error.kind === 'vault' ? error.message : `worker error (${error.kind})`;
	return { id, kind: 'error', error: { kind: 'vault', message: `${WORKER_NAME}: ${message}` } };
}

scope.onmessage = (event: MessageEvent) => {
	const envelope = event.data as { id?: unknown } | null;
	const id = typeof envelope?.id === 'number' ? envelope.id : 0;
	try {
		scope.postMessage(handleRequest(state, event.data as ParsedRequest));
	} catch (cause) {
		scope.postMessage(errorEnvelope(id, cause));
	}
};
