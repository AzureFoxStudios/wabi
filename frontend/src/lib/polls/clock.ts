/** What tells the time, for a test. */
export interface Clock {
	now: () => number;
	after: (ms: number, run: () => void) => () => void;
}
const real: Clock = {
	now: () => Date.now(),
	after: (ms, run) => { const timer = setTimeout(run, ms); return () => clearTimeout(timer); }
};

/** Says the time at the end of a poll, and at every midnight before it, when "tomorrow" becomes "today". Returns the way to stop it. */
export function followEnd(ends: string | null, tick: (now: number) => void, clock = real): () => void {
	let stop = () => {};
	const wait = () => {
		const now = clock.now();
		const left = ends ? Date.parse(ends) - now : 0;
		if (left <= 0) return;
		stop = clock.after(Math.min(left, new Date(now).setHours(24, 0, 0, 0) - now), () => {
			tick(clock.now());
			wait();
		});
	};
	wait();
	return () => stop();
}
