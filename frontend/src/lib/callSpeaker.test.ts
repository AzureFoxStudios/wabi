/** One choice of speaker for everything a call is heard through, whether that plays already or starts later. */
import { afterEach, expect, test } from 'bun:test';
import { callSpeaker, callSpeakersChanged, graphPlayer, pickCallSpeaker, playsCall, throughCallSpeaker } from './callSpeaker';

/** Plays on '' until it is told otherwise. The browser refuses the speakers in `refuses`, and takes its time with those in `slow`. */
class Player {
	on = '';
	constructor(private refuses: string[] = [], private slow: string[] = []) {}
	async setSinkId(id: string) {
		if (this.slow.includes(id)) await settle();
		if (this.refuses.includes(id)) throw new DOMException('Requested device not found', 'NotFoundError');
		this.on = id;
	}
}
const ends: (() => void)[] = [];
const plays = <Kind extends Player>(player: Kind) => { ends.push(playsCall(player)); return player; };
const settle = async () => { for (let turn = 0; turn < 20; turn++) await Promise.resolve(); };
afterEach(async () => { for (const end of ends.splice(0)) end(); await pickCallSpeaker('default'); });

test('everything that plays goes there, also what starts later; what has ended is left alone', async () => {
	const [voice, gone] = [plays(new Player()), new Player()];
	playsCall(gone)();
	expect(await pickCallSpeaker('headset')).toBe(true);
	const later = plays(new Player()), element = new Player();
	const { destroy } = throughCallSpeaker(element as never);
	await settle();
	expect([voice.on, gone.on, later.on, element.on, callSpeaker()]).toEqual(['headset', '', 'headset', 'headset', 'headset']);
	destroy();
	expect(await pickCallSpeaker('default')).toBe(true); // the browser's row for "whatever the system uses"
	expect([voice.on, later.on, element.on, callSpeaker()]).toEqual(['', '', 'headset', '']);
});

test('one that does not start is not the choice, and what starts later goes where the rest is', async () => {
	const voice = plays(new Player(['broken']));
	await pickCallSpeaker('headset');
	expect(await pickCallSpeaker('broken')).toBe(false);
	const later = plays(new Player());
	await settle();
	expect([voice.on, later.on, callSpeaker()]).toEqual(['headset', 'headset', 'headset']);
});

test('everything goes there or nothing does', async () => {
	const [first, second] = [plays(new Player()), plays(new Player(['headset']))];
	await pickCallSpeaker('monitor');
	expect(await pickCallSpeaker('headset')).toBe(false);
	await settle();
	expect([first.on, second.on, callSpeaker()]).toEqual(['monitor', 'monitor', 'monitor']);
});

test('another one is picked while the first is still starting: the last one counts, whatever becomes of the first', async () => {
	const voice = plays(new Player(['broken'], ['broken', 'headset']));
	expect(await Promise.all([pickCallSpeaker('broken'), pickCallSpeaker('monitor')])).toEqual([true, true]);
	expect([voice.on, callSpeaker()]).toEqual(['monitor', 'monitor']);
	const later = plays(new Player());
	await settle();
	expect(later.on).toBe('monitor');
	expect(await Promise.all([pickCallSpeaker('headset'), pickCallSpeaker('broken')])).toEqual([true, false]);
	await settle();
	expect([voice.on, callSpeaker()]).toEqual(['monitor', 'monitor']);
});

test('a browser that plays everything where it wants says no', async () => {
	ends.push(playsCall({}));
	expect(await pickCallSpeaker('headset')).toBe(false);
	expect(callSpeaker()).toBe('');
});

test('a voice that begins while one is tried that does not start is heard where the others are', async () => {
	const voice = plays(new Player(['broken'], ['broken']));
	await pickCallSpeaker('headset');
	const picking = pickCallSpeaker('broken'), later = plays(new Player(['broken']));
	expect(await picking).toBe(false);
	await settle();
	expect([voice.on, later.on, callSpeaker()]).toEqual(['headset', 'headset', 'headset']);
});

test('one that ends while the others change over has no say', async () => {
	const voice = plays(new Player()), end = playsCall(new Player(['headset'], ['headset']));
	const picking = pickCallSpeaker('headset');
	end();
	expect(await picking).toBe(true);
	expect([voice.on, callSpeaker()]).toEqual(['headset', 'headset']);
});

test('something is plugged in while a speaker is being picked: the picked one counts', async () => {
	const voice = plays(new Player([], ['headset']));
	const picking = pickCallSpeaker('headset');
	callSpeakersChanged(['default', 'laptop', 'headset']);
	expect(await picking).toBe(true);
	await settle();
	expect([voice.on, callSpeaker()]).toEqual(['headset', 'headset']);
});

test('the speaker is gone, and a voice begins before the browser says so: all of them play on the usual one', async () => {
	const voice = plays(new Player());
	await pickCallSpeaker('headset');
	const gone = ['headset'], later = plays(new Player(gone));
	await settle();
	expect([voice.on, later.on, callSpeaker()]).toEqual(['', '', '']);
	gone.pop();
	callSpeakersChanged(['default', 'laptop', 'headset']);
	await settle();
	expect([voice.on, later.on, callSpeaker()]).toEqual(['headset', 'headset', 'headset']);
});

test('where a page may choose the speaker only shortly after a click, a voice that begins later goes there at the next one', async () => {
	const page = globalThis as Record<string, unknown>, { addEventListener } = page;
	let click = () => {}, allowed = true;
	page.addEventListener = (event: string, run: () => void) => { if (event === 'click') click = run; };
	class Strict extends Player {
		override async setSinkId(id: string) { if (!allowed) throw new DOMException('A user gesture is required', 'NotAllowedError'); await super.setSinkId(id); }
	}
	try {
		const voice = plays(new Strict());
		await pickCallSpeaker('headset');
		allowed = false;
		const later = plays(new Strict());
		await settle();
		expect([voice.on, later.on, callSpeaker()]).toEqual(['headset', '', 'headset']);
		allowed = true;
		click();
		await settle();
		expect(later.on).toBe('headset');
		allowed = false; // not even right after a click
		expect(await pickCallSpeaker('monitor')).toBe(false);
		expect(callSpeaker()).toBe('headset');
	} finally { page.addEventListener = addEventListener; }
});

test('the choice is there again when the page is opened the next time', async () => {
	const page = globalThis as Record<string, unknown>, { localStorage } = page, kept = new Map<string, string>();
	page.localStorage = { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => { kept.set(key, value); } };
	try {
		await pickCallSpeaker('headset');
		const nextTime = './callSpeaker.ts?next-time';
		expect((await import(nextTime)).callSpeaker()).toBe('headset');
	} finally { page.localStorage = localStorage; }
});

test('unplugged, the call is heard on the usual speaker; plugged in again, it goes back', async () => {
	const voice = plays(new Player());
	await pickCallSpeaker('headset');
	callSpeakersChanged(['default', 'laptop']);
	await settle();
	expect([voice.on, callSpeaker()]).toEqual(['', '']);
	callSpeakersChanged(['default', 'laptop', 'headset']);
	await settle();
	expect([voice.on, callSpeaker()]).toEqual(['headset', 'headset']);
});

test('where only an <audio> can choose its speaker, an audio graph plays through one, and never through two', async () => {
	const page = globalThis as Record<string, unknown>, { HTMLMediaElement: Element, Audio: Sound } = page;
	const made: (Player & { srcObject: unknown; playing: boolean })[] = [];
	class Media extends Player {
		srcObject: unknown = null; playing = false;
		constructor() { super(['broken'], ['headset']); made.push(this); }
		async play() { this.playing = true; }
		pause() { this.playing = false; }
	}
	Object.assign(page, { HTMLMediaElement: Media, Audio: Media });
	try {
		const wires = new Set(['speakers']);
		const context = { destination: 'speakers', createMediaStreamDestination: () => ({ stream: 'the sound of the call' }) };
		const name = (node: unknown) => node === 'speakers' ? 'speakers' : 'element';
		const out = { connect: (to: unknown) => { wires.add(name(to)); }, disconnect: (to: unknown) => { wires.delete(name(to)); } };
		const playing = () => made.filter((one) => one.playing && one.srcObject).map((one) => one.on);
		const end = playsCall(graphPlayer(context as never, out as never));
		expect(await pickCallSpeaker('broken')).toBe(false);
		await settle();
		expect([[...wires], playing()]).toEqual([['speakers'], []]);
		await Promise.all([pickCallSpeaker('headset'), pickCallSpeaker('monitor')]);
		expect([[...wires], playing()]).toEqual([['element'], ['monitor']]);
		await pickCallSpeaker('default');
		expect([[...wires], playing()]).toEqual([['speakers'], []]);
		await pickCallSpeaker('headset');
		expect(playing()).toEqual(['headset']);
		end();
		expect(playing()).toEqual([]);
		// Ended while it is still changing over.
		const endNext = playsCall(graphPlayer(context as never, out as never));
		endNext();
		await settle(); await settle();
		expect(playing()).toEqual([]);
	} finally { Object.assign(page, { HTMLMediaElement: Element, Audio: Sound }); }
});
