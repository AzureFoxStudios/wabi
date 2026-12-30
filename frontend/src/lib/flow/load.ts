// ---------------------------------------------------------------------------
// The player and the windows are only fetched when somebody needs them, and on a
// weak line that can go wrong. Many browsers never ask again for a script whose
// import failed, and Vite never asks again for its stylesheet. So the files are
// brought by plain requests first (src/app.html), and only imported once all of
// them are there. What fails can then simply be tried again.
// ---------------------------------------------------------------------------

/** Throws when it does not come, and leaves it to the caller to say so: the app's own notice is for screens, not for a map nobody pressed. */
export async function fetchQuietly<T>(load: () => Promise<T>, windows = false): Promise<T> {
	await window.__wabiFetchFlow?.(windows);
	const quiet = (event: Event) => event.stopImmediatePropagation();
	addEventListener('vite:preloadError', quiet, true);
	try {
		return await load();
	} finally {
		removeEventListener('vite:preloadError', quiet, true);
	}
}

/** Seconds until the next try, after so many that failed. */
export const waitAfter = (failures: number): number => [5, 15, 60][Math.min(Math.max(failures, 1), 3) - 1];
