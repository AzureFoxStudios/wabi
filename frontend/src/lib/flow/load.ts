// ---------------------------------------------------------------------------
// The player and the windows are only fetched when somebody needs them, and on a
// weak line that can go wrong. Many browsers never ask again for a script whose
// import failed, and Vite never asks again for its stylesheet. So the files are
// brought by plain requests first (src/app.html), and only imported once all of
// them are there. What fails can then simply be tried again.
// ---------------------------------------------------------------------------

/** `old`: a better line does not help. The server has a new Wabi, and this page is still the old one. */
export class NotLoaded extends Error {
	constructor(cause: unknown, readonly old: boolean) {
		super(String((cause as Error)?.message ?? cause), { cause });
	}
}
/** The server says the file is not there. No answer at all, or one from a server that is just starting, is only a bad moment. */
export const answered = (status: number | undefined): boolean => status !== undefined && status >= 400 && status < 500 && status !== 429 && status !== 408;

/** Throws when it does not come, and leaves it to the caller to say so: the app's own notice is for screens, not for a map nobody pressed. */
export async function fetchQuietly<T>(load: () => Promise<T>, windows = false): Promise<T> {
	try {
		await window.__wabiFetchFlow?.(windows);
	} catch (error) {
		throw new NotLoaded(error, answered((error as { status?: number }).status));
	}
	const quiet = (event: Event) => event.stopImmediatePropagation();
	addEventListener('vite:preloadError', quiet, true);
	try {
		return await load();
	} catch (error) {
		// The files were there, so this browser would say the same every time.
		throw new NotLoaded(error, true);
	} finally {
		removeEventListener('vite:preloadError', quiet, true);
	}
}

/** Seconds until the next try, after so many that failed. */
export const waitAfter = (failures: number): number => [5, 15, 60][Math.min(Math.max(failures, 1), 3) - 1];
