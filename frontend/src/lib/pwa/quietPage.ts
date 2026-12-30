let keepers = 0;
let released: (() => void)[] = [];

/** Something on the page needs the line for itself, like signing in: the offline copy waits until this is called off. */
export function keepLineFree(): () => void {
	let mine = true;
	keepers++;
	return () => {
		if (!mine) return;
		mine = false;
		if (--keepers) return;
		const waiting = released;
		released = [];
		for (const go of waiting) go();
	};
}

function lineFree(): Promise<void> {
	return keepers ? new Promise((resolve) => released.push(resolve)) : Promise.resolve();
}

/**
 * Resolves when the page has loaded and nothing more has arrived for a moment. The offline copy of
 * the app is several megabytes; started at once it took the line from the page being opened.
 */
export async function whenPageIsQuiet({ still = 1500, atMost = 20_000 } = {}): Promise<void> {
	await lineFree();
	return new Promise((resolve) => {
		let timer: ReturnType<typeof setTimeout>;
		let observer: PerformanceObserver | null = null;
		const done = () => {
			clearTimeout(timer);
			clearTimeout(limit);
			observer?.disconnect();
			resolve();
		};
		const wait = () => {
			clearTimeout(timer);
			timer = setTimeout(done, still);
		};
		const limit = setTimeout(done, atMost);
		try {
			observer = new PerformanceObserver(wait);
			observer.observe({ type: 'resource' });
		} catch {
			/* Not supported: the pause alone has to do. */
		}
		wait();
	});
}
