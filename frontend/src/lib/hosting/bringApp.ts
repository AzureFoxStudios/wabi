const wait = (ms: number) => new Promise<void>((resolve) => {
	const again = () => { clearTimeout(timer); removeEventListener('online', again); resolve(); };
	const timer = setTimeout(again, ms);
	addEventListener('online', again);
});

/**
 * Fetches the files the app opens with while somebody still types (the script in src/app.html).
 * `tell` hears how much has arrived. A file that gets lost is asked for again. After a few times the
 * app opens anyway and goes on by itself, but only when `answers` says that somebody is there:
 * leaving without a signal ends in the browser's own error page.
 */
export async function bringApp(tell: (share: number) => void, answers: () => Promise<boolean>, pause = wait): Promise<void> {
	for (let tries = 0; ; tries++) {
		try { await window.__wabiFetchApp?.((here, all) => tell(here / all)); break; }
		catch {
			if (tries >= 3 && await answers()) break;
			await pause(Math.min(1000 * 3 ** tries, 15_000));
		}
	}
	tell(1);
}

/** The small room comes before the app (lib/firstRoom). Null when its files don't make it: then the app itself is waited for. */
export async function bringRoom(pause = wait): Promise<typeof import('../firstRoom/open') | null> {
	for (let tries = 0; tries < 4; tries++) {
		try { await window.__wabiFetchRoom?.(); return await import('../firstRoom/open'); }
		catch { await pause(1000 * 2 ** tries); }
	}
	return null;
}
