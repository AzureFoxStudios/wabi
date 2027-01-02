import { expect, test } from 'bun:test';
import { CallLine } from './callLine';

const VOICE = 620; // bytes of one piece, every 40 ms

/** A made-up line, in made-up time: so many bytes a second and `delay` ms each way, everything in the order it came. */
function world(line: { rate: number; delay: number; answers?: boolean }) {
	let now = 0, free = 0, held = 0;
	const later: { at: number; run: () => void }[] = [];
	const heard = new Map<string, (data?: unknown) => void>();
	const at = (time: number, run: () => void) => { later.push({ at: time, run }); };
	/** Says how long this will take to the other end. */
	const send = (bytes: number, arrived = () => {}) => {
		free = Math.max(free, now) + bytes * 1000 / line.rate;
		const comes = Math.max(free + line.delay, held);
		at(comes, arrived);
		return comes - now;
	};
	const socket = {
		connected: true,
		on: (event: string, run: (data?: unknown) => void) => heard.set(event, run),
		off: (event: string) => heard.delete(event),
		emit: (_event: string, data: { fill?: string }) => { send(60 + (data.fill?.length ?? 0), () => { if (line.answers !== false) at(now + line.delay, () => heard.get('wabidb-pong')?.(data)); }); }
	};
	const calls = new CallLine(socket, () => now);
	const stop = calls.listen(() => {});
	return {
		calls, line, stop, heard,
		/** The page did nothing for so long. */
		sleep(ms: number) { now += ms; },
		/** Somebody talks and there is always more of a picture: how late the voice came at worst, and the bytes of pictures a second.
		 *  Every `lostEvery` ms a packet gets lost, and what is behind it waits until it has been sent again. */
		talk(ms: number, pictures = true, lostEvery = Infinity) {
			let late = 0, sent = 0;
			for (const end = now + ms; now < end; now += 5) {
				if (now % lostEvery === 0) held = now + 3 * line.delay;
				for (const one of later.filter((entry) => entry.at <= now).sort((a, b) => a.at - b.at)) { later.splice(later.indexOf(one), 1); one.run(); }
				if (now % 40 === 0) late = Math.max(late, send(VOICE) - line.delay);
				if (now % 200 === 0) calls.tick();
				for (let i = 0; pictures && i < 4 && calls.hasRoom(calls.piece); i++) { const bytes = calls.piece; send(bytes); calls.took(bytes); sent += bytes; }
			}
			return { late: Math.round(late), perSecond: Math.round(sent * 1000 / ms) };
		}
	};
}

test.each([[300, 30], [300, 250], [150, 125], [1000, 125]])('on %i kbit/s a word waits briefly behind the pictures, which still use the line (%i ms away)', (kilobits, delay) => {
	const { talk, stop } = world({ rate: kilobits * 125, delay });
	talk(10_000);
	const { late, perSecond } = talk(20_000);
	stop();
	expect(late).toBeLessThan(400);
	expect(perSecond).toBeGreaterThan((kilobits * 125 - VOICE * 25) * 0.6);
});

test('a line that gets weak in the middle of a picture lets the voice through again', () => {
	const { talk, line, stop } = world({ rate: 1_000_000, delay: 50 });
	talk(10_000);
	line.rate = 37_500;
	talk(8_000); // what was under way already cannot be taken back
	expect(talk(10_000).late).toBeLessThan(400);
	stop();
});

test('a quick line that is far away carries everything', () => {
	const { talk, stop } = world({ rate: 5_000_000, delay: 125 });
	talk(4_000);
	expect(talk(4_000).perSecond).toBeGreaterThan(270_000);
	stop();
});

test('a lost packet now and then is no full line: the pictures go on, with a short stop each time', () => {
	const { talk, stop } = world({ rate: 2_500_000, delay: 125 });
	talk(10_000);
	const whole = talk(10_000).perSecond;
	expect(talk(60_000, true, 900).perSecond).toBeGreaterThan(whole * 0.4);
	stop();
});

test('when the way gets longer for good, the pictures go on after a moment', () => {
	const { talk, line, stop } = world({ rate: 1_000_000, delay: 50 });
	talk(10_000);
	line.delay = 300;
	talk(15_000);
	expect(talk(10_000).perSecond).toBeGreaterThan(100_000);
	stop();
});

/** For so long somebody else's picture comes in ten times a second, `late` ms late; null: nobody has one. Here nobody sends any. */
function watch({ calls, talk }: ReturnType<typeof world>, ms: number, late: number | null): void {
	for (let i = 0; i < ms / 100; i++) {
		if (late !== null) calls.heard(late);
		talk(100, false);
	}
}

test.each([[20, true], [400, false]])('answers are slow from now on, and pictures of the others come %i ms late: the way has become longer: %p', (late, longer) => {
	const all = world({ rate: 1_000_000, delay: 50 });
	watch(all, 5_000, 20);
	all.line.delay = 300;
	watch(all, 10_000, late);
	expect(all.calls.late() < 60).toBe(longer);
	all.stop();
});

test.each([[null, true], [20, false]])('answers are late now and then, and pictures of the others come (%p): that is how this line is, so own pictures still go: %p', (late, go) => {
	const all = world({ rate: 1_000_000, delay: 50 });
	for (let i = 0; i < 4; i++) for (const [delay, ms] of [[50, 3_000], [150, 2_400]]) {
		all.line.delay = delay;
		watch(all, ms, late);
	}
	expect(all.calls.late()).toBeWithin(150, 250);
	expect(all.calls.hasRoom(1_000)).toBe(go);
	all.calls.wordsFirst = true;
	expect(all.calls.hasRoom(1_000)).toBe(false);
	all.stop();
});

test('a try with something big says nothing about how late this line is by itself', () => {
	const all = world({ rate: 20_000, delay: 50 });
	let longer = 0;
	watch(all, 3_000, null);
	all.calls.tryWith(3_000, (one) => { longer = one; });
	watch(all, 2_000, null);
	expect(longer).toBeGreaterThan(100);
	all.line.delay = 150;
	watch(all, 2_400, 20);
	expect(all.calls.hasRoom(1_000)).toBe(false);
	all.stop();
});

test('the pictures get used to a way that became much longer, and the voices only to a part of that', () => {
	const all = world({ rate: 1_000_000, delay: 50 });
	watch(all, 5_000, null);
	all.line.delay = 450;
	watch(all, 10_000, null);
	expect(all.calls.late()).toBeLessThan(60);
	expect(all.calls.voicesLate()).toBeGreaterThan(400);
	all.stop();
});

test('a line that has less room than the voices need gets nothing of a picture, and nobody gets used to words that come later and later', () => {
	const { talk, line, calls, stop } = world({ rate: 100_000, delay: 50 });
	talk(5_000, false);
	line.rate = 15_450; // the voices and the marks need 15,620
	talk(20_000);
	expect(talk(10_000).perSecond).toBe(0);
	talk(60_000, false);
	expect(calls.voicesLate()).toBeGreaterThan(400);
	stop();
});

test('no more is under way than the pictures of a moment, so words come soon when the line turns weak all of a sudden', () => {
	const { talk, line, calls, stop } = world({ rate: 5_000_000, delay: 125 });
	calls.carriesAtMost(100_000);
	expect(talk(20_000).perSecond).toBeGreaterThan(100_000);
	line.rate = 37_500;
	expect(talk(10_000).late).toBeLessThan(1_500);
	stop();
});

test('no piece of a picture goes while words wait, whatever they wait for', () => {
	const { talk, line, calls, stop } = world({ rate: 100_000, delay: 50 });
	talk(5_000, false);
	expect(calls.hasRoom(1_000)).toBe(true);
	line.rate = 10_000;
	talk(3_000, false);
	expect([calls.underWay, calls.hasRoom(1_000)]).toEqual([0, false]);
	stop();
});

test('a dead line gets no more than one window of pictures, and a new connection starts anew', () => {
	const { talk, line, calls, heard, stop } = world({ rate: 100_000, delay: 50 });
	talk(5_000);
	line.rate = 0.001;
	talk(1_000);
	expect(talk(5_000).perSecond).toBe(0);
	line.rate = 100_000;
	heard.get('disconnect')!();
	expect(calls.hasRoom(calls.piece)).toBe(true);
	stop();
});

test('a server that loses its answers while the line is dead does not end the measuring', () => {
	const { talk, line, calls, stop } = world({ rate: 100_000, delay: 50 });
	talk(5_000);
	line.answers = false; // what does not get out waits at the server, up to a limit
	talk(30_000);
	line.answers = true;
	talk(3_000);
	expect(calls.late()).toBeLessThan(400);
	expect(talk(5_000).perSecond).toBeGreaterThan(20_000);
	stop();
});

test('only a line on which nothing comes at all is silent, not one that is full, and not a page that slept', () => {
	const { talk, line, calls, sleep, stop } = world({ rate: 100_000, delay: 50 });
	talk(5_000, false);
	sleep(60_000);
	calls.tick();
	expect(calls.silent()).toBeLessThan(1_500);
	talk(5_000);
	line.rate = 10_000;
	talk(10_000, false);
	expect(calls.late()).toBeGreaterThan(2_000);
	expect(calls.silent()).toBeLessThan(1_500);
	line.rate = 0.001;
	talk(10_000, false);
	expect(calls.silent()).toBeGreaterThan(3_000);
	calls.heard(); // the voice of somebody else, for example
	expect(calls.silent()).toBe(0);
	stop();
});

test('a server from before the marks still gets the pictures', () => {
	const { talk, calls, stop } = world({ rate: 5_000_000, delay: 50, answers: false });
	talk(7_000);
	expect(talk(1_000, false).perSecond).toBe(0);
	expect([calls.measured, calls.tight, calls.hasRoom(100_000), calls.silent()]).toEqual([false, false, true, 0]);
	stop();
});

test('a piece counts from when it goes out: what is still being locked is not behind a mark that overtakes it', async () => {
	let now = 0;
	const marks: number[] = [];
	const socket = { connected: true, on: () => {}, off: () => {}, emit: (event: string) => { if (event === 'wabidb-ping') marks.push(now); } };
	const line = new CallLine(socket, () => now), stop = line.listen(() => {});
	now = 1_000;
	line.tick();
	const before = marks.length;
	let locked = () => {};
	line.took(50_000, new Promise<void>((done) => { locked = done; }));
	now = 1_010;
	expect(marks.length).toBe(before); // a mark now would say how long the line takes for a piece that is not on it yet
	expect(line.hasRoom(1)).toBe(false); // but it is on its way, so there is no room for another one
	locked();
	await Promise.resolve();
	expect(marks.length).toBe(before + 1);
	stop();
});
