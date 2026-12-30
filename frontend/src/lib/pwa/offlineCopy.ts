/**
 * Keeps the copy of Wabi on this device up to date. The worker (static/sw.js) fetches it; a browser
 * gives it five minutes for that and then stops it, which on a weak signal is not enough. What it has
 * stays, so asking again goes on from there.
 */
const FIRST_WAIT_MS = 15_000;
const LONGEST_WAIT_MS = 10 * 60_000;

type Installing = Pick<ServiceWorker, 'state' | 'addEventListener'>;
type Registration = Pick<ServiceWorkerRegistration, 'addEventListener'> & { installing: Installing | null };

/**
 * Calls `again` when a worker gave up before it was complete. Waits longer each time in a row.
 * `again` gives the registration to watch from then on: after a first visit it is a new one.
 */
export function goOnAfterStop(first: Registration, again: () => Promise<Registration>, later: (run: () => void, ms: number) => void = (run, ms) => void setTimeout(run, ms)): void {
	let wait = FIRST_WAIT_MS;
	const watched = new Set<unknown>();
	const goOn = () => {
		later(() => void again().then(watchRegistration, goOn), wait);
		wait = Math.min(LONGEST_WAIT_MS, wait * 2);
	};
	const watchWorker = (worker: Installing | null) => {
		if (!worker || watched.has(worker)) return;
		watched.add(worker);
		let complete = false;
		worker.addEventListener('statechange', () => {
			if (worker.state === 'installed' || worker.state === 'activating' || worker.state === 'activated') {
				complete = true;
				wait = FIRST_WAIT_MS;
			} else if (worker.state === 'redundant' && !complete) {
				goOn();
			}
		});
	};
	const watchRegistration = (registration: Registration) => {
		if (!watched.has(registration)) {
			watched.add(registration);
			registration.addEventListener('updatefound', () => watchWorker(registration.installing));
		}
		watchWorker(registration.installing);
	};
	watchRegistration(first);
}

/** Which version this page is. The build writes it there (scripts/build.mjs). */
export function pageVersion(): string {
	return document.querySelector<HTMLMetaElement>('meta[name="wabi-version"]')?.content ?? '';
}

/** Wabi runs. Until this is said, the worker takes its copy for one that does not start and asks the server the next time. */
export function tellWorkerItStarted(): void {
	if (typeof navigator !== 'undefined') navigator.serviceWorker?.controller?.postMessage({ type: 'wabi-started', version: pageVersion() });
}
