/**
 * RED stub - final signatures only; the implementation lands in GREEN.
 */
import type { HealerAutomationApi } from './api';

export type SghUriHandler = (params: Record<string, unknown>) => Promise<void>;

export interface UriHandlerDeps {
	readonly automation: HealerAutomationApi;
	readonly notify: (message: string) => void;
}

export function createSghUriHandler(_deps: UriHandlerDeps): SghUriHandler {
	return () => Promise.resolve();
}
