/**
 * Resolves when the page has loaded and nothing more has arrived for a moment. The offline copy of
 * the app is several megabytes; started at once it took the line from the page being opened.
 */
export function whenPageIsQuiet({ still = 1500, atMost = 20_000 } = {}): Promise<void> {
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
