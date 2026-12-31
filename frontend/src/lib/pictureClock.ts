/**
 * pictureClock.ts: calls `tick` every so many ms, also while nobody looks at the page. A page behind
 * another tab gets no animation frames, and its own timers come once a second; those of a worker go on.
 */
export interface PictureClock {
	every(ms: number): void;
	stop(): void;
}

export function startPictureClock(tick: () => void, ms: number): PictureClock {
	let worker: Worker | null = null;
	let timer: ReturnType<typeof setInterval> | undefined;
	let pause = ms, stopped = false;
	const withoutWorker = () => {
		worker?.terminate();
		worker = null;
		clearInterval(timer);
		if (!stopped) timer = setInterval(tick, pause);
	};
	try {
		worker = new Worker(new URL('./pictureClock.worker.ts', import.meta.url), { type: 'module' });
		worker.onmessage = tick;
		worker.onerror = withoutWorker;
		worker.postMessage(ms);
	} catch {
		withoutWorker();
	}
	return {
		every(ms) {
			if (ms === pause || stopped) return;
			pause = ms;
			if (worker) worker.postMessage(ms); else withoutWorker();
		},
		stop() {
			stopped = true;
			worker?.terminate();
			clearInterval(timer);
		}
	};
}
