import { expect, test } from 'bun:test';
import { CallLine } from './callLine';
import { Delay } from './pictureViewer';
import { VoiceRoom } from './thinVoice';

/** Bytes of one piece of a voice on its way, and how much of the voice is in it. */
const PIECE = { full: { bytes: 620, ms: 40 }, thin: { bytes: 520, ms: 120 } };
type Shape = keyof typeof PIECE;

/** The server keeps 128 packets for somebody who does not take them, and loses what comes after that. Some more are in the
 *  hands of its network already. */
const KEPT = 170;

/** Somebody in a call, in made-up time. Everything goes over their one line, each way in the order it came: so many
 *  bytes a second, and `delay` ms to the server. `others` talk as well; they pack their voices as this end asks them to. */
function talk(line: { up: number; down: number; delay: number; others?: number }) {
	let now = 0;
	const flying: { at: number; land: () => void }[] = [];
	const ways = { up: { waiting: [] as { bytes: number; land: () => void }[], credit: 0 }, down: { waiting: [] as { bytes: number; land: () => void }[], credit: 0 } };
	const heard = new Map<string, (data?: unknown) => void>();
	const put = (way: 'up' | 'down', bytes: number, land: () => void) => { if (way === 'up' || ways.down.waiting.length < KEPT) ways[way].waiting.push({ bytes, land }); };
	const size = (event: string, data: unknown) => 90 + event.length + JSON.stringify(data).length;
	const calls = new CallLine({
		connected: true,
		on: (event: string, run: (data?: unknown) => void) => heard.set(event, run),
		off: () => {},
		emit: (event: string, data: unknown) => put('up', size(event, data), () => put('down', size(event, data), () => heard.get('wabidb-pong')!(data)))
	}, () => now);
	const stop = calls.listen(() => {});
	const room = new VoiceRoom(), delays = new Map<number, Delay>();
	let theirs: Shape = 'full', said: Shape = 'full';
	return {
		room, line, stop,
		/** So many seconds go by; `each` is called twice in every one. How late the words came at most and mostly, each way. */
		for(seconds: number, each = (_second: number) => {}) {
			const late = { out: [] as number[], in: [] as number[] };
			for (const end = now + seconds * 1000; now < end; now += 10) {
				if (now % 500 === 0) each((now - end) / 1000 + seconds);
				for (const [name, way] of Object.entries(ways) as ['up' | 'down', typeof ways.up][]) {
					way.credit = way.waiting.length ? way.credit + line[name] / 100 : 0;
					while (way.waiting.length && way.credit >= way.waiting[0].bytes) {
						const one = way.waiting.shift()!;
						way.credit -= one.bytes;
						flying.push({ at: now + line.delay, land: one.land });
					}
				}
				while (flying.length && flying[0].at <= now) flying.shift()!.land();

				const mine: Shape = room.thin ? 'thin' : 'full', at = now;
				if (said !== mine) { said = mine; put('up', 250, () => { theirs = mine; }); }
				if (now % PIECE[mine].ms === 0 && !room.stuck) put('up', PIECE[mine].bytes, () => late.out.push(now - at - line.delay));
				for (let i = 0; i < (line.others ?? 1); i++) if (now % PIECE[theirs].ms === 0) put('down', PIECE[theirs].bytes, () => {
					late.in.push(now - at - line.delay);
					if (!delays.has(i)) delays.set(i, new Delay());
					delays.get(i)!.came(at, now);
				});
				if (now % 200 === 0) {
					calls.tick();
					room.look(now, calls.measured ? calls.late() : 0, Math.max(0, ...[...delays.values()].map((delay) => delay.look())), false);
					const bytes = room.trial(now, line.others ?? 1);
					if (bytes) calls.tryWith(bytes, (longer) => room.tried(now, longer));
				}
			}
			const of = (all: number[]) => { const sorted = all.toSorted((a, b) => a - b); return { most: sorted.at(-1) ?? Infinity, middle: sorted[sorted.length >> 1] ?? Infinity, pieces: sorted.length }; };
			return { out: of(late.out), in: of(late.in) };
		}
	};
}

const ONE_BAR = { up: 50_000 / 8, down: 100_000 / 8, delay: 300 }, GOOD = { up: 125_000, down: 500_000, delay: 40 };

test('on one bar of signal the words come on time from the first seconds on', () => {
	const { for: go, room, stop } = talk({ ...ONE_BAR });
	go(12);
	expect(room.thin).toBe(true);
	const { out, in: come } = go(600);
	stop();
	expect(out.middle).toBeLessThan(150);
	expect(come.middle).toBeLessThan(150);
	expect(Math.max(out.most, come.most)).toBeLessThan(1_000); // while it tries whether the line is better
});

test('a good line keeps the full voice, and half a second without anything now and then is no weak line', () => {
	const { for: go, line, room, stop } = talk({ ...GOOD, delay: 125 });
	go(300, (second) => {
		Object.assign(line, second % 6 === 0 ? { up: 0, down: 0 } : GOOD, { delay: 125 });
		expect(room.thin).toBe(false);
	});
	stop();
});

test('when the line gets good again so does the voice, and it stays', () => {
	const { for: go, line, room, stop } = talk({ ...ONE_BAR });
	go(30);
	Object.assign(line, GOOD);
	go(65);
	expect(room.thin).toBe(false);
	go(300, () => expect(room.thin).toBe(false));
	stop();
});

test('whoever comes back from a dead line is heard as they speak, not with what they said meanwhile', () => {
	const { for: go, line, room, stop } = talk({ ...GOOD });
	go(20);
	Object.assign(line, { up: 0, down: 0 });
	go(3);
	expect(room.stuck).toBe(true);
	go(40);
	Object.assign(line, ONE_BAR);
	go(15); // first comes what waited at the server, and one bar needs seconds for that
	expect(room.stuck).toBe(false);
	expect(go(10).out.most).toBeLessThan(600);
	stop();
});

test('many voices at once fill the way in: the own one still gets out, so it is not held back', () => {
	const { for: go, room, stop } = talk({ up: 20_000, down: 30_000, delay: 60, others: 3 });
	go(20, () => expect(room.stuck).toBe(false));
	expect(room.thin).toBe(true);
	expect(go(20).in.middle).toBeLessThan(200);
	stop();
});

test('with pictures on the line there is something else to give way first', () => {
	const looks = (pictures: boolean) => {
		const room = new VoiceRoom();
		let now = 0;
		while (!room.thin) room.look(now += 200, 500, 0, pictures);
		return now;
	};
	expect(looks(true)).toBeGreaterThan(looks(false) * 2);
});
