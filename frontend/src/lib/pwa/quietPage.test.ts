import { expect, test } from 'bun:test';
import { whenPageIsQuiet } from './quietPage';

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test('waits until nothing has arrived for a while, and not for ever', async () => {
	const original = globalThis.PerformanceObserver;
	let arrives = () => {}, stopped = false;
	globalThis.PerformanceObserver = class {
		constructor(callback: () => void) { arrives = callback; }
		observe() {}
		disconnect() { stopped = true; }
	} as unknown as typeof PerformanceObserver;
	try {
		let quiet = false;
		const waiting = whenPageIsQuiet({ still: 80, atMost: 5000 }).then(() => { quiet = true; });
		for (let at = 0; at < 4; at++) { await pause(40); arrives(); }
		expect(quiet).toBe(false);
		await waiting;
		expect(stopped).toBe(true);

		const busy = setInterval(() => arrives(), 10);
		const began = performance.now();
		await whenPageIsQuiet({ still: 80, atMost: 200 });
		clearInterval(busy);
		expect(performance.now() - began).toBeLessThan(2000);
	} finally {
		globalThis.PerformanceObserver = original;
	}
});
