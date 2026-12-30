const keepers = { busy: 0, call: 0 };
const taken = () => keepers.busy + keepers.call;
let released: (() => void)[] = [];
const LONGEST_MS = 3 * 60_000;
let telling: ReturnType<typeof setInterval> | undefined;
let channel: BroadcastChannel | null = null;

/** The worker that fetches a new version listens to this (static/sw.js). It can't see what the page does. */
function tellWorker(): void {
	channel ??= typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel('wabi-line');
	channel?.postMessage(keepers.call ? 'call' : 'busy');
}

/**
 * Something on the page needs the line for itself, like signing in or a call: the offline copy and new
 * versions wait until this is called off, at most for a while. Only a `call` they wait for to the end.
 */
export function keepLineFree(what: keyof typeof keepers = 'busy'): () => void {
	let mine = true;
	const first = !taken();
	keepers[what]++;
	if (first) {
		tellWorker();
		telling = setInterval(tellWorker, 1000);
	}
	return () => {
		if (!mine) return;
		mine = false;
		keepers[what]--;
		if (taken()) return;
		clearInterval(telling);
		const waiting = released;
		released = [];
		for (const go of waiting) go();
	};
}

function lineFree(): Promise<void> {
	return taken() ? new Promise((resolve) => released.push(resolve)) : Promise.resolve();
}

/**
 * Resolves when the page has loaded and nothing more has arrived for a moment. The offline copy of
 * the app is several megabytes; started at once it took the line from the page being opened.
 */
export async function whenPageIsQuiet({ still = 1500, atMost = 20_000 } = {}): Promise<void> {
	// A page that never gets done may be a broken one, and then the next version has to come.
	await Promise.race([lineFree(), new Promise((resolve) => setTimeout(resolve, LONGEST_MS))]);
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
