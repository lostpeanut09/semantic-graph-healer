/**
 * Shared blocked-open race for the derived-data IndexedDB stores: a blocked
 * upgrade can leave the open pending forever (another window holds the old
 * connection), so setup races a timeout and degrades instead of stalling.
 * A late-completing open closes itself — nobody else owns its handle.
 */
export async function raceOpenTimeout<T extends { close(): void }>(
	opening: Promise<T>,
	timeoutMs: number,
): Promise<T | null> {
	let timer: number | undefined;
	const timeout = new Promise<null>((resolve) => {
		timer = window.setTimeout(() => resolve(null), timeoutMs);
	});
	try {
		const db = await Promise.race([opening, timeout]);
		if (db === null) opening.then((late) => late.close()).catch(() => undefined);
		return db;
	} finally {
		if (timer !== undefined) window.clearTimeout(timer);
	}
}
