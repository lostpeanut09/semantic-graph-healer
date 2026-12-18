/**
 * Owns the analysis worker's whole lifecycle: the Blob URL, the Worker
 * instance, the request/response epoch and the pending map. It is the only
 * module allowed to know `Worker` exists (04-RESEARCH Pattern 2).
 *
 * INF-01's shipped-bug class is a worker that outlives the plugin (Dataview
 * #760, obsidian-similar-notes #8: about 2 GB per reload). `dispose()` is the
 * single cleanup path and the caller registers it on the plugin component.
 */
import { toGraphError, type GraphError } from '../model/errors';
import {
	parseWorkerRequest,
	parseWorkerResponse,
	type ParsedRequest,
	type ParsedResponse,
} from '../workers/workerProtocol';

/** Creates the Worker for a Blob URL; tests inject a fake here. */
export type WorkerFactory = (url: string) => Worker;

/** Everything the host needs at construction, with the platform pieces injectable. */
export interface WorkerHostOptions {
	source: string;
	create?: WorkerFactory;
	createObjectUrl?: (blob: Blob) => string;
	revokeObjectUrl?: (url: string) => void;
	/** Per-request budget in ms; defaults to {@link WORKER_REQUEST_TIMEOUT_MS}, `0` disables the race. */
	requestTimeoutMs?: number;
}

/** Distributes `Omit` over the union so each request kind keeps its payload type. */
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** A caller-supplied request: the protocol union without its host-assigned id. */
export type WorkerRequestInput = DistributiveOmit<ParsedRequest, 'id'>;

interface PendingEntry {
	resolve: (response: ParsedResponse) => void;
	reject: (error: GraphError) => void;
	epoch: number;
	/** Timeout handle, cleared on every settle path (response, error, dispose). */
	timer: number | undefined;
}

/**
 * Default per-request budget: generous enough for a legitimate 100k-note
 * analysis (scale bench median ~131 s serialized), so it fires only on a
 * genuinely wedged worker. Tunable through {@link WorkerHostOptions.requestTimeoutMs}.
 */
export const WORKER_REQUEST_TIMEOUT_MS = 5 * 60 * 1000;

/** The rejection message every pending request gets when the host is disposed. */
const ABORTED_MESSAGE = 'worker disposed';

/** The rejection message a request gets when its worker never answers in time. */
const TIMEOUT_MESSAGE = 'worker request timed out';

/** Owns the analysis worker lifecycle: creation, request routing, epoch and cleanup. */
export class WorkerHost {
	private worker: Worker | null = null;
	private url: string | null = null;
	private epoch = 0;
	private nextId = 1;
	/** Terminal after {@link dispose}: the plugin is unloading, nothing may spawn a worker again. */
	private disposed = false;
	private readonly pending = new Map<number, PendingEntry>();
	private readonly source: string;
	private readonly create: WorkerFactory;
	private readonly createObjectUrl: (blob: Blob) => string;
	private readonly revokeObjectUrl: (url: string) => void;
	private readonly requestTimeoutMs: number;

	constructor(options: WorkerHostOptions) {
		this.source = options.source;
		// The default factory is the only reference to the global Worker.
		this.create = options.create ?? ((url) => new Worker(url));
		this.createObjectUrl = options.createObjectUrl ?? ((blob) => URL.createObjectURL(blob));
		this.revokeObjectUrl = options.revokeObjectUrl ?? ((url) => URL.revokeObjectURL(url));
		this.requestTimeoutMs = options.requestTimeoutMs ?? WORKER_REQUEST_TIMEOUT_MS;
	}

	/** Lazily creates the URL and worker; only reached while the host is live. */
	private ensure(): Worker {
		if (this.worker) return this.worker;
		this.url = this.createObjectUrl(new Blob([this.source], { type: 'text/javascript' }));
		const worker = this.create(this.url);
		// Bound to this exact instance: a terminated worker's queued events must
		// never reject or resolve requests issued against its replacement.
		worker.onmessage = (event: MessageEvent) => {
			if (this.worker === worker) this.handleMessage(event.data);
		};
		worker.onerror = (event: ErrorEvent) => {
			if (this.worker === worker) this.failWorker(event.message || 'worker error');
		};
		// A message that fails deserialization never reaches onmessage: without this
		// the awaiting caller would stay pending forever and stall the pass.
		worker.onmessageerror = () => {
			if (this.worker === worker) {
				this.rejectAll({ kind: 'vault', message: 'worker message error' });
			}
		};
		this.worker = worker;
		return worker;
	}

	/**
	 * Terminal worker failure (crash, OOM, uncaught error): reject everything
	 * pending, then discard the instance so the next request recreates it
	 * lazily. Keeping the dead Worker would leave every later request waiting
	 * for a reply that can never come.
	 */
	private failWorker(message: string): void {
		const worker = this.worker;
		this.worker = null;
		// Late messages from the dead worker must not settle requests of the next one.
		this.epoch++;
		if (worker) {
			worker.onmessage = null;
			worker.onerror = null;
			worker.onmessageerror = null;
			worker.terminate();
		}
		if (this.url) {
			this.revokeObjectUrl(this.url);
			this.url = null;
		}
		this.rejectAll({ kind: 'vault', message });
	}

	private handleMessage(raw: unknown): void {
		const parsed = parseWorkerResponse(raw);
		if (!parsed.ok) {
			// Only a message naming a live request may reject it; anything else is noise.
			const id = (raw as { id?: unknown } | null)?.id;
			if (typeof id === 'number') {
				const entry = this.pending.get(id);
				if (entry && entry.epoch === this.epoch && this.release(id, entry)) {
					entry.reject(parsed.error);
				}
			}
			return;
		}
		const response = parsed.value;
		const entry = this.pending.get(response.id);
		if (!entry) return;
		// A response from a previous epoch must never resolve a newer request.
		if (entry.epoch !== this.epoch) return;
		if (this.release(response.id, entry)) entry.resolve(response);
	}

	/** Sends one request and resolves with its validated response; rejects once disposed. */
	request(request: WorkerRequestInput): Promise<ParsedResponse> {
		// Terminal state: an in-flight pass must not resurrect the worker after unload.
		// eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- GraphError is a plain tagged object by design (D-03), never an Error
		if (this.disposed) return Promise.reject({ kind: 'vault', message: ABORTED_MESSAGE });
		// The host is the only sender, so it validates the envelope here: a malformed
		// request is rejected exactly like a malformed response, before it can spawn a
		// worker or consume an id.
		const parsed = parseWorkerRequest({ ...request, id: this.nextId });
		if (!parsed.ok) {
			// eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- GraphError is a plain tagged object by design (D-03), never an Error
			return Promise.reject(parsed.error);
		}
		const worker = this.ensure();
		const id = this.nextId++;
		const epoch = this.epoch;
		return new Promise<ParsedResponse>((resolve, reject) => {
			const entry: PendingEntry = { resolve, reject, epoch, timer: undefined };
			this.pending.set(id, entry);
			// Per-request race (the raceWithTimeout / raceOpenTimeout idiom): a wedged
			// worker rejects this caller instead of leaving it pending forever. The
			// timer is cleared by release() on every settle path.
			if (this.requestTimeoutMs > 0) {
				entry.timer = window.setTimeout(() => {
					if (!this.release(id, entry)) return;
					// eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- GraphError is a plain tagged object by design (D-03), never an Error
					reject({ kind: 'vault', message: TIMEOUT_MESSAGE });
				}, this.requestTimeoutMs);
			}
			try {
				worker.postMessage(parsed.value);
			} catch (error) {
				// A non-cloneable payload throws synchronously: never leave the caller pending.
				if (this.release(id, entry)) {
					// eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- GraphError is a plain tagged object by design (D-03), never an Error
					reject(toGraphError(error));
				}
			}
		});
	}

	/**
	 * Terminate, revoke and reject: the only cleanup path, and terminal - every
	 * later request is rejected instead of spawning a worker that would outlive
	 * the plugin. Idempotent: a second call finds nothing to terminate or revoke.
	 */
	dispose(): void {
		this.disposed = true;
		this.epoch++;
		this.worker?.terminate();
		this.worker = null;
		if (this.url) this.revokeObjectUrl(this.url);
		this.url = null;
		this.rejectAll({ kind: 'vault', message: ABORTED_MESSAGE });
	}

	private rejectAll(error: GraphError): void {
		for (const [id, entry] of this.pending) {
			if (this.release(id, entry)) entry.reject(error);
		}
	}

	/** Removes one pending entry and clears its timeout; false when it already settled. */
	private release(id: number, entry: PendingEntry): boolean {
		if (this.pending.get(id) !== entry) return false;
		this.pending.delete(id);
		if (entry.timer !== undefined) {
			window.clearTimeout(entry.timer);
			entry.timer = undefined;
		}
		return true;
	}
}
