import type { CanvasFileInput } from '../core/detection/canvas';

/** One canvas that was not read, with the reason it was skipped. */
export interface CanvasSkip {
	readonly path: string;
	readonly reason: string;
}

/** Everything one canvas pass produced: parsed canvases and explicit skips. */
export interface CanvasReadResult {
	readonly canvases: CanvasFileInput[];
	readonly skipped: CanvasSkip[];
}

/**
 * Canvas port. Takes no `TFile`, so a fake - or a future non-vault canvas
 * store - can implement the contract without importing `obsidian`.
 */
export interface CanvasSource {
	readAll(): Promise<CanvasReadResult>;
}
