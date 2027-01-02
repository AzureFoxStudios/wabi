import { expect, test } from 'bun:test';
import { followEnd, type Clock } from './clock';

/** A clock that stands until somebody turns it, in the zone of this machine. */
function clockAt(start: Date) {
	let at = start.getTime();
	const due = new Set<{ at: number; run: () => void }>();
	const clock: Clock = {
		now: () => at,
		after(ms, run) {
			const one = { at: at + ms, run };
			due.add(one);
			return () => { due.delete(one); };
		}
	};
	return {
		clock, due,
		until(moment: Date) {
			for (;;) {
				const next = [...due].filter((one) => one.at <= moment.getTime()).sort((a, b) => a.at - b.at)[0];
				if (!next) break;
				due.delete(next);
				at = next.at;
				next.run();
			}
			at = moment.getTime();
		}
	};
}

test('a poll that is open over midnight still ends', () => {
	const turning = clockAt(new Date(2027, 0, 4, 22));
	const ends = new Date(2027, 0, 6, 20);
	const told: number[] = [];
	followEnd(ends.toISOString(), (now) => told.push(now), turning.clock);
	turning.until(new Date(2027, 0, 5, 9));
	expect(told).toEqual([new Date(2027, 0, 5).getTime()]);
	turning.until(new Date(2027, 0, 7));
	expect(told).toEqual([new Date(2027, 0, 5), new Date(2027, 0, 6), ends].map((day) => day.getTime()));
	expect(turning.due.size).toBe(0);
});

test('one that never ends, or has ended, waits for nothing, and a card that goes stops waiting', () => {
	const turning = clockAt(new Date(2027, 0, 4, 22));
	const never = () => { throw new Error('nobody asked'); };
	followEnd(null, never, turning.clock);
	followEnd(new Date(2027, 0, 4, 22).toISOString(), never, turning.clock);
	expect(turning.due.size).toBe(0);
	followEnd(new Date(2027, 0, 4, 23).toISOString(), never, turning.clock)();
	expect(turning.due.size).toBe(0);
	const stop = followEnd(new Date(2027, 0, 5, 9).toISOString(), () => {}, turning.clock);
	turning.until(new Date(2027, 0, 5, 1));
	stop();
	expect(turning.due.size).toBe(0);
});
