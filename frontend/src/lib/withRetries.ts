/** A slow line drops a file or an answer now and then: asked for again before anybody is told. */
export async function withRetries<Result>(load: () => Promise<Result>, pauses = [1000, 3000]): Promise<Result> {
	for (const pause of pauses) {
		try { return await load(); }
		catch (error) { console.warn('[App] Something did not arrive, trying again:', error); }
		await new Promise((resolve) => setTimeout(resolve, pause));
	}
	return load();
}

/** That long, or until the connection is back. */
export const pauseOrOnline = (ms: number) => new Promise<void>((go) => {
	const goOn = () => { clearTimeout(timer); removeEventListener('online', goOn); go(); };
	const timer = setTimeout(goOn, ms);
	addEventListener('online', goOn);
});

/**
 * Loads a screen with its styles. After a stylesheet was lost, the bundler's loader counts it as
 * done, so the next import succeeds without it and the screen opens bare. Whatever styles are
 * missing then are fetched here first.
 */
export async function withStyles<Module>(load: () => Promise<Module>): Promise<Module> {
	const module = await load();
	const lost = [...document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"][href*="/_app/immutable/"]')].filter((link) => !link.sheet);
	await Promise.all(lost.map((old) => new Promise<void>((resolve, reject) => {
		const link = old.cloneNode() as HTMLLinkElement;
		link.onload = () => { old.remove(); resolve(); };
		link.onerror = () => { link.remove(); reject(new Error(`Styles did not arrive: ${link.href}`)); };
		old.after(link);
	})));
	return module;
}
