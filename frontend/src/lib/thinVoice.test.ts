import { expect, test } from 'bun:test';
import { CallLine } from './callLine';
import { VoiceRoom } from './thinVoice';

/** Bytes of one piece of a voice on its way, and how much of the voice is in it. */
const PIECE = { full: { bytes: 620, ms: 40 }, thin: { bytes: 520, ms: 120 } };
type Shape = keyof typeof PIECE;

/** The server keeps 128 packets for somebody who does not take them, and loses what comes after that. Some more are in the
 *  hands of its network already. */
const KEPT = 170;

/** Bytes a second each way, and ms to the server. `others`: so many talk as well, one if nothing is said. `load`: something
 *  big comes in over the same line, and so many ms of it wait in front of everything else. */
interface Line { up: number; down: number; delay: number; others?: number; load?: number }

/** Somebody in a call, in made-up time. Everything goes over their one line, each way in the order it came. The others pack
 *  their voices as this end asks them to. */
function talk(line: Line) {
	const way = () => ({ waiting: [] as { bytes: number; land?: () => void }[], credit: 0 });
	let now = 0, tries = 0, ways = { up: way(), down: way() }, flying: { at: number; land: () => void }[] = [];
	let calls: CallLine, stop = () => {}, theirs: Shape = 'full', said: Shape = 'full';
	const room = new VoiceRoom();
	const put = (to: 'up' | 'down', bytes: number, land: () => void) => {
		if (to === 'up' || ways.down.waiting.filter((one) => one.land).length < KEPT) ways[to].waiting.push({ bytes, land });
	};
	const size = (event: string, data: unknown) => 90 + event.length + JSON.stringify(data).length;
	/** The connection is a new one, as when a call begins. `took`: until the server had let this person in. */
	const begin = (took = 2 * line.delay + 50) => {
		stop();
		ways = { up: way(), down: way() };
		flying = [];
		theirs = said = 'full';
		const heard = new Map<string, (data?: unknown) => void>();
		calls = new CallLine({
			connected: true,
			on: (event: string, run: (data?: unknown) => void) => heard.set(event, run),
			off: () => {},
			emit: (event: string, data: { fill?: string }) => {
				if (data.fill) tries++;
				put('up', size(event, data), () => put('down', size(event, data), () => heard.get('wabidb-pong')!(data)));
			}
		}, () => now);
		stop = calls.listen(() => {});
		room.begin(now, took);
	};
	begin();
	return {
		room, line, begin, stop: () => stop(),
		/** So many seconds without a call. */
		later(seconds: number) { stop(); now += seconds * 1000; },
		/** So many seconds go by; `each` is called twice in every one. How late the words came mostly and at most, each way,
		 *  how many pieces came, and how often the line was tried. */
		for(seconds: number, each = (_second: number) => {}) {
			const late = { out: [] as number[], in: [] as number[] }, triedBefore = tries;
			for (const end = now + seconds * 1000; now < end; now += 10) {
				if (now % 500 === 0) each((now - end) / 1000 + seconds);
				// It comes twice as fast as the line takes it, until so much of it waits.
				if (line.load && ways.down.waiting.reduce((sum, { bytes }) => sum + bytes, 0) < line.load * line.down / 1000) ways.down.waiting.push({ bytes: line.down / 50 });
				for (const [name, way] of Object.entries(ways) as ['up' | 'down', typeof ways.up][]) {
					way.credit = way.waiting.length ? way.credit + line[name] / 100 : 0;
					while (way.waiting.length && way.credit >= way.waiting[0].bytes) {
						const { bytes, land } = way.waiting.shift()!;
						way.credit -= bytes;
						if (land) flying.push({ at: now + line.delay, land });
					}
				}
				while (flying.length && flying[0].at <= now) flying.shift()!.land();

				const mine: Shape = room.thin ? 'thin' : 'full', at = now;
				if (said !== mine) { said = mine; put('up', 250, () => { theirs = mine; }); }
				if (now % PIECE[mine].ms === 0 && !room.stuck) put('up', PIECE[mine].bytes, () => late.out.push(now - at - line.delay));
				for (let i = 0; i < (line.others ?? 1); i++) if (now % PIECE[theirs].ms === 0) put('down', PIECE[theirs].bytes, () => {
					calls.heard();
					late.in.push(now - at - line.delay);
				});
				if (now % 200 === 0) {
					calls.tick();
					room.look(now, calls.measured ? calls.late() : 0, calls.silent(), false);
					room.tryAgain(now, calls.trip, (bytes, back) => calls.tryWith(bytes, back));
				}
			}
			const of = (all: number[]) => { const sorted = all.toSorted((a, b) => a - b); return { middle: sorted[sorted.length >> 1] ?? 0, most: sorted.at(-1) ?? 0, pieces: sorted.length }; };
			const out = of(late.out), come = of(late.in);
			return { out, middle: Math.max(out.middle, come.middle), most: Math.max(out.most, come.most), tries: tries - triedBefore };
		}
	};
}

const ONE_BAR = { up: 50_000 / 8, down: 100_000 / 8, delay: 300 }, GOOD = { up: 125_000, down: 500_000, delay: 40 };
const DEAD = { up: 0, down: 0 };

test('a call that begins on one bar of signal is on time from the first words on', () => {
	const { for: go, stop } = talk({ ...ONE_BAR });
	const { middle, most } = go(10);
	stop();
	expect(middle).toBeLessThan(150);
	expect(most).toBeLessThan(800);
});

test('a good line that turns into one bar: no word is thrown away, soon they are on time again, and it is seldom tried', () => {
	const { for: go, line, room, stop } = talk({ ...GOOD });
	go(20);
	Object.assign(line, ONE_BAR);
	go(12, () => expect(room.stuck).toBe(false));
	expect(room.thin).toBe(true);
	const { middle, most, tries } = go(2_400);
	stop();
	expect(middle).toBeLessThan(150);
	expect(most).toBeLessThan(1_000); // while it tries whether the line is better
	expect(tries).toBeLessThan(10);
});

test('a good line keeps the full voice, and half a second without anything now and then is no weak line', () => {
	const { for: go, line, room, stop } = talk({ ...GOOD, delay: 125 });
	const stall = (second: number) => { Object.assign(line, second % 7 === 0 ? DEAD : { up: GOOD.up, down: GOOD.down }); };
	go(300, (second) => { stall(second); expect(room.thin).toBe(false); });
	// And after a tunnel it has the full voice back at once.
	Object.assign(line, DEAD);
	go(3);
	expect(room.thin).toBe(true);
	go(5, stall);
	expect(room.thin).toBe(false);
	stop();
});

test('a line that stands still for two seconds now and then has the full voice back at once, however often it does', () => {
	const { for: go, line, room, stop } = talk({ ...GOOD });
	let thin = 0, looks = 0;
	go(1_200, (second) => {
		Object.assign(line, second > 10 && second % 45 < 2 ? DEAD : { up: GOOD.up, down: GOOD.down });
		looks++;
		if (room.thin) thin++;
	});
	stop();
	expect(thin / looks).toBeWithin(0.01, 0.1);
});

test('it is not tried while words are late', () => {
	const room = new VoiceRoom();
	let tries = 0;
	room.begin(0, 1_000);
	for (const [now, late] of [[200, 400], [400, 400], [600, 0], [800, 0]]) {
		room.look(now, late, 0, false);
		room.tryAgain(now, 80, () => { tries++; });
		expect(tries).toBe(late ? 0 : 1);
	}
});

test('when the line gets good again so does the voice, and it stays', () => {
	const { for: go, line, room, stop } = talk({ ...ONE_BAR });
	const goodAgain = (weak: number, good: Line, after: number) => {
		Object.assign(line, ONE_BAR);
		go(weak);
		expect(room.thin).toBe(true);
		Object.assign(line, good);
		go(after);
		expect(room.thin).toBe(false);
		go(300, () => expect(room.thin).toBe(false));
	};
	// The way is as long as before, and only takes more. That shows when it is tried, at least every eight minutes.
	const wider = { ...GOOD, delay: ONE_BAR.delay };
	goodAgain(30, wider, 70);
	goodAgain(2_400, wider, 485);
	goodAgain(30, wider, 70); // the long wait is forgotten
	// The answers come much quicker than when it was tried last: that is another line.
	goodAgain(2_400, GOOD, 5);
	stop();
});

test('a weak line whose way is now longer and now shorter is not tried more often for that', () => {
	const { for: go, line, room, stop } = talk({ ...ONE_BAR });
	const { tries } = go(2_400, (second) => { if (second % 30 === 0) line.delay = second % 60 ? 220 : 300; });
	stop();
	expect(room.thin).toBe(true);
	expect(tries).toBeLessThan(12);
});

test('in a room with others too, when the line carries the usual voices', () => {
	const { for: go, line, room, stop } = talk({ up: 37_500, down: 1_250_000, delay: 40, others: 2 });
	go(20, () => expect(room.thin).toBe(false));
	const good = { ...line };
	Object.assign(line, DEAD);
	go(3);
	Object.assign(line, good);
	go(5);
	expect(room.thin).toBe(false);
	go(300, () => expect(room.thin).toBe(false));
	stop();
});

test('a line that takes a try but not the usual voices of all the others does not go to and fro', () => {
	const { for: go, room, stop } = talk({ up: 62_500, down: 62_500, delay: 40, others: 5 });
	let full = 0, before = true;
	go(2_400, () => { if (before && !room.thin) full++; before = room.thin; });
	stop();
	expect(full).toBeWithin(2, 10);
});

test('a new connection finds out at once how good the line is', () => {
	const { for: go, line, room, begin, stop } = talk({ ...ONE_BAR });
	go(2_400);
	Object.assign(line, GOOD);
	begin();
	expect(room.thin).toBe(true); // nobody knows yet
	go(1);
	expect(room.thin).toBe(false);

	// When it is still weak it is tried again as at the beginning, and not after the eight minutes that the last wait took.
	Object.assign(line, ONE_BAR);
	begin();
	go(10);
	Object.assign(line, GOOD);
	go(65);
	expect(room.thin).toBe(false);
	stop();
});

test('the next call begins as the line is then, and a slow answer of the server is no weak line for long', () => {
	const { for: go, line, room, begin, later, stop } = talk({ ...ONE_BAR });
	go(60);
	later(7_200);
	Object.assign(line, GOOD);
	begin();
	expect(room.thin).toBe(false);
	begin(2_000);
	go(1);
	expect(room.thin).toBe(false);
	stop();
});

test('a slow beginning is only a guess until words are late or two tries fail: nothing else has to give way before', () => {
	const { for: go, line, room, begin, stop } = talk({ ...GOOD });
	begin(2_000);
	go(1, () => expect(room.weak).toBe(false));
	Object.assign(line, ONE_BAR);
	begin();
	expect([room.thin, room.weak]).toEqual([true, false]);
	go(3);
	expect([room.thin, room.weak]).toEqual([true, false]); // one answer may come late because this computer has so much to do
	go(7);
	expect(room.weak).toBe(true);
	begin(); // the next connection is over the same line
	expect(room.weak).toBe(true);
	Object.assign(line, GOOD);
	go(70);
	expect([room.thin, room.weak]).toEqual([false, false]);
	stop();
	const late = new VoiceRoom();
	late.begin(0, 2_000);
	late.look(200, 800, 0, false);
	expect(late.weak).toBe(true);
});

test('a connection that is replaced on a weak line goes on thin, also when the server is near', () => {
	const { for: go, room, begin, stop } = talk({ ...ONE_BAR, delay: 60 });
	go(20);
	begin();
	expect(room.thin).toBe(true);
	expect(go(10).middle).toBeLessThan(150);
	stop();
});

test('what is said while the line is dead is not kept: whoever comes back is heard as they speak', () => {
	const { for: go, line, room, stop } = talk({ ...GOOD });
	go(20);
	Object.assign(line, DEAD);
	go(3);
	expect(room.stuck).toBe(true);
	go(40);
	Object.assign(line, ONE_BAR);
	go(1);
	expect(room.stuck).toBe(false);
	go(20); // what was still on its way comes first, and one bar needs seconds for it
	expect(go(10).out.most).toBeLessThan(600);
	stop();
});

test.each([0, 1])('something big comes in while she talks and %i others do: her words get out all the same', (others) => {
	const { for: go, room, stop } = talk({ ...ONE_BAR, others, load: 2_500 });
	go(20);
	const { out } = go(20, () => expect(room.stuck).toBe(false));
	stop();
	expect(out.pieces).toBeGreaterThan(160); // of 166
	expect(out.middle).toBeLessThan(200);
});

test.each([['good', GOOD, true], ['weak', ONE_BAR, false]] as const)('nothing comes from the server any more on a line that was %s before', (_, before, gone) => {
	const { for: go, line, room, stop } = talk({ ...before });
	go(40);
	Object.assign(line, DEAD);
	go(3);
	expect([room.stuck, room.gone]).toEqual([true, false]);
	go(9);
	expect([room.stuck, room.gone]).toEqual([true, gone]); // a weak line is the reason itself
	Object.assign(line, ONE_BAR);
	go(20);
	expect([room.stuck, room.gone]).toEqual([false, false]);
	stop();
});

test('words that would get out only seconds later are not kept, until there is room for them again', () => {
	const room = new VoiceRoom(), stuck: boolean[] = [];
	// All that waits is on the way out, and then it is on the way in. Something comes from the server all the time.
	for (const [i, out] of [0, 900, 1_800, 1_200, 600, 300, 1_200].entries()) {
		room.look(i * 200, 2_000, 0, false, out);
		stuck.push(room.stuck);
	}
	expect(stuck).toEqual([false, false, true, true, true, false, false]);
});

test('many voices at once fill the way in: the own one still gets out, so it is not held back', () => {
	const { for: go, room, stop } = talk({ up: 20_000, down: 30_000, delay: 60, others: 3 });
	go(20, () => expect(room.stuck).toBe(false));
	expect(room.thin).toBe(true);
	expect(go(20).middle).toBeLessThan(200);
	stop();
});

test('it takes a while of late answers, and with pictures on the line longer, because they give way first', () => {
	const room = new VoiceRoom();
	let now = 0;
	const lateFor = (pictures: boolean) => {
		const from = now;
		while (!room.thin) room.look(now += 200, 500, 0, pictures);
		return now - from;
	};
	const alone = lateFor(false);
	expect(alone).toBeGreaterThan(800);
	// The next call is an hour later: nothing of that hour counts.
	room.begin(now += 3_600_000, 80);
	expect(lateFor(true)).toBeGreaterThan(alone * 2);
	// Nothing else can help in time when words are nearly a second late.
	room.begin(now += 3_600_000, 80);
	room.look(now += 200, 0, 0, true);
	room.look(now += 200, 800, 0, true);
	expect(room.thin).toBe(true);
});
