/**
 * madeUpCall.ts: a whole call over the server in made-up time, to see what a weak line does to it. Real is what every app
 * brings along: the video lane with its line, its brakes, its wishes to the server and the thin voice. Made up are the clock,
 * the encoder, the lines, and a server that does what ours does: it hands everything on in the order it came, keeps so many
 * packets for somebody who does not take them and loses the rest, answers marks, and leaves out what somebody asks it to.
 *
 * A minute of a call takes a fraction of a second. `madeUpTime()` first, `realTime()` when the tests are done.
 */
import { get } from 'svelte/store';
import { VoiceRoom } from '../src/lib/thinVoice';
import type { WabidbVideoSource } from '../src/lib/pictureStreams';
import { wabidbPictureTrouble } from '../src/lib/pictureTrouble';
import { WabidbVideoLane } from '../src/lib/wabidbVideoLane';

type Run = () => void;
type Shape = 'full' | 'thin';
/** One piece of a voice on its way, and how much of the voice is in it. Measured in the app. */
const VOICE = { full: { bytes: 620, ms: 40 }, thin: { bytes: 520, ms: 120 } };
/** Of the pieces of a thin voice in which nobody speaks one in so many goes out. */
const ONE_IN = 8;
/** Bytes that every packet has around it on its way. */
const AROUND = 70;
/** The server keeps 128 packets for one listener. Some more are in the hands of its network already. */
const KEPT = 170;
const TCP_PACKET = 1_400;

// ---------------------------------------------------------------------------- the clock

/** `whose`: the person whose app does it, so that whatever comes of it is theirs as well. */
interface Due { at: number; nth: number; run: Run; whose: Person | null; off: boolean }
let now = 0, nth = 0, whose: Person | null = null;
/** The next one first: a heap. */
const dues: Due[] = [];
const sooner = (a: Due, b: Due) => a.at < b.at || (a.at === b.at && a.nth < b.nth);

function at(time: number, run: Run): Due {
	const due: Due = { at: Math.max(now, time), nth: nth++, run, whose, off: false };
	let i = dues.push(due) - 1;
	for (let up = (i - 1) >> 1; i > 0 && sooner(due, dues[up]); up = (i - 1) >> 1) { dues[i] = dues[up]; i = up; }
	dues[i] = due;
	return due;
}

function next(): Due {
	const [first] = dues, last = dues.pop()!;
	for (let i = 0; dues.length;) {
		let down = 2 * i + 1;
		if (down + 1 < dues.length && sooner(dues[down + 1], dues[down])) down++;
		if (down >= dues.length || !sooner(dues[down], last)) { dues[i] = last; break; }
		dues[i] = dues[down];
		i = down;
	}
	return first;
}

function until(time: number): void {
	while (dues.length && dues[0].at <= time) {
		const due = next();
		now = due.at;
		if (due.off) continue;
		whose = due.whose;
		due.run();
	}
	now = time;
	whose = null;
}

const timers = new Map<number, Due>();
function timer(run: Run, ms: number, again: boolean): number {
	const id = ++nth, wait = Math.max(1, ms);
	const ring = () => {
		if (again) timers.set(id, at(now + wait, ring)); else timers.delete(id);
		run();
	};
	timers.set(id, at(now + wait, ring));
	return id;
}
function stopTimer(id: number): void {
	const due = timers.get(id);
	if (due) due.off = true;
	timers.delete(id);
}

/** The picture clock lives in one of these. */
class Worker {
	onmessage: ((event: object) => void) | null = null;
	private due: Due | null = null;
	postMessage(ms: number): void {
		this.terminate();
		const ring = () => { this.due = at(now + ms, ring); this.onmessage?.({ data: 0 }); };
		this.due = at(now + ms, ring);
	}
	terminate(): void { if (this.due) this.due.off = true; }
}

// ---------------------------------------------------------------------------- pictures

/** Bytes of a full picture for each point: an ordinary camera, and a page full of text, which is as big however few bits it may use. */
const FULL = { camera: 24_000 / (640 * 360), screen: 85_000 / (1280 * 720) };
const KINDS: WabidbVideoSource[] = ['camera', 'screen'];

/** Keeps to its bits a second as Chromium's does: after a big picture the next ones are smaller, but none is smaller than so. */
class VideoEncoder {
	encodeQueueSize = 0;
	private readonly from = whose!;
	private over = 0;
	private settings: any = null;
	constructor(private readonly host: { output: (chunk: object) => void }) {}
	static async isConfigSupported() { return { supported: true }; }
	configure(settings: any): void { this.settings = settings; }
	encode({ timestamp }: { timestamp: number }, { keyFrame }: { keyFrame: boolean }): void {
		const { width, height, bitrate, framerate, contentHint } = this.settings, kind = contentHint === 'text' ? 'screen' : 'camera';
		const each = bitrate / 8 / framerate, least = kind === 'screen' ? 250 : width * height / 220;
		const bytes = Math.round(keyFrame ? Math.max(FULL[kind] * width * height, bitrate / 32) : Math.max(least, Math.min(each * 2, each - this.over * 0.15)));
		this.over = Math.max(0, this.over + bytes - each);
		this.encodeQueueSize++;
		const taken = now;
		at(now + 12, () => {
			this.encodeQueueSize--;
			this.host.output({ type: keyFrame ? 'key' : 'delta', timestamp, byteLength: bytes, copyTo: (into: Uint8Array) => {
				new DataView(into.buffer).setUint32(0, taken);
				into.set([this.from.id, KINDS.indexOf(kind), width >> 8, width & 255], 4);
			} });
		});
	}
	close(): void {}
}

class VideoDecoder {
	decodeQueueSize = 0;
	private readonly who = whose!;
	constructor(private readonly host: { output: (picture: object) => void }) {}
	configure(): void {}
	decode({ timestamp, data }: { timestamp: number; data: Uint8Array }): void {
		const [, , , , from, kind, high, low] = data;
		this.who.seen.push({ at: now, from, kind: KINDS[kind], width: high * 256 + low, old: now - new DataView(data.buffer).getUint32(0) });
		this.host.output({ timestamp, displayWidth: 2, displayHeight: 2, close() {} });
	}
	close(): void {}
}

/** `perSecond`: how often there is something new to see. */
const source = (width: number, height: number, perSecond: number): any => {
	const from = now;
	return { width, height, count: () => 1 + Math.floor((now - from) / 1000 * perSecond), getTracks: () => [{ stop() {} }] };
};
const documentOf = () => ({
	hidden: false,
	createElement: (what: string) => what === 'video'
		? { srcObject: null as any, async play() {}, get videoWidth() { return this.srcObject?.width; }, get videoHeight() { return this.srcObject?.height; }, getVideoPlaybackQuality() { return { totalVideoFrames: this.srcObject?.count() ?? 0 }; } }
		: { width: 0, height: 0, getContext: () => ({ drawImage() {} }), captureStream: () => ({ getTracks: () => [] }) }
});

// ---------------------------------------------------------------------------- lines and the server

let seed = 1;
const luck = () => (seed = seed * 16807 % 2147483647) / 2147483647;

/** One way of somebody's connection: everything in its order. */
class Way {
	private readonly waiting: { bytes: number; run: Run }[] = [];
	private due: Due | null = null;
	private since = 0;
	private last = 0;
	/** So many ms more for what leaves now. */
	uneven: (now: number) => number = () => 0;
	/** `rate`: bytes a second; `delay`: ms; `loss`: of so many packets one gets lost, and holds up everything behind it until it was sent again. */
	constructor(private rate: number, readonly delay: number, private readonly loss: number, private readonly most = Infinity) {}

	/** Whether it was kept. */
	send(bytes: number, run: Run): boolean {
		if (this.waiting.length >= this.most) return false;
		if (this.waiting.push({ bytes, run }) === 1) this.begin();
		return true;
	}
	/** Something big goes over the same line from now on, and so many seconds of it wait in front of everything else. */
	alsoCarries(seconds: number): void {
		const piece = () => { this.send(this.rate / 20, piece); };
		for (let i = 0; i < seconds * 20; i++) piece();
	}
	change(kilobits: number): void {
		if (this.waiting.length) this.waiting[0].bytes -= this.rate * (now - this.since) / 1000;
		this.rate = kilobits * 125;
		this.begin();
	}
	private begin(): void {
		if (this.due) this.due.off = true;
		this.since = now;
		if (this.waiting.length && this.rate > 0) this.due = at(now + this.waiting[0].bytes * 1000 / this.rate, () => {
			const { bytes, run } = this.waiting.shift()!, lost = luck() > (1 - this.loss) ** Math.ceil(bytes / TCP_PACKET);
			// Never before what went out earlier.
			this.last = Math.max(this.last, now + this.delay + this.uneven(now) + (lost ? 2 * this.delay + 20 : 0));
			at(this.last, run);
			this.due = null;
			this.begin();
		});
	}
}

export interface Line {
	/** Kilobits a second. */
	up?: number; down?: number;
	/** Ms to the server. */
	delay?: number;
	/** The part of the packets that gets lost. */
	loss?: number;
}
export const GOOD = 20_000;
export const ONE_BAR: Line = { up: 50, down: 100, delay: 300, loss: 0.01 };
/** From Thailand to Florida: far, and now and then a packet gets lost. */
export const FLORIDA: Line = { delay: 125, loss: 0.01 };

interface Choice extends Line {
	talks?: boolean;
	/** They only listen, or were silenced: the server passes on neither their voice nor their words about pictures. */
	listens?: boolean;
	/** An app from before all this: it sends what it wants and says nothing. */
	older?: boolean;
}

export class Person {
	readonly heard: { at: number; from: number; late: number }[] = [];
	/** What of somebody's voice never came: it did not get out, or the server had no room to keep it. In ms. */
	readonly missed: { at: number; from: number; ms: number }[] = [];
	readonly seen: { at: number; from: number; kind: WabidbVideoSource; width: number; old: number }[] = [];
	readonly up: Way;
	readonly down: Way;
	readonly lane: WabidbVideoLane;
	leaveOut: string[] = [];
	private readonly view = `view-${++nth}`;
	private readonly events = new Map<string, Set<(data?: unknown) => void>>();
	private readonly voices = new VoiceRoom();
	private shape: Shape;
	private stuck = false;
	private quiet = 0;
	private sound: 'none' | 'on' | 'paused' = 'none';
	private sounded = false;
	private gone = false;

	/** `comes`: into a call that goes on already. Then everybody's pictures are there before their app can say a word. */
	constructor(private readonly others: Person[], readonly id: number, private readonly call: CallOf, readonly choice: Choice, comes = false) {
		const { up = GOOD, down = GOOD, delay = 30, loss = 0 } = choice;
		this.up = new Way(up * 125, delay, loss);
		this.down = new Way(down * 125, delay, loss, KEPT);
		const emit = (event: string, data: object, answer?: (error: unknown, answer?: object) => void) =>
			this.up.send(JSON.stringify(data).length + AROUND, () => this.serve(event, data, answer));
		const socket = {
			id: `socket-${id}`, connected: true, emit,
			on: (event: string, run: (data?: unknown) => void) => { this.events.set(event, (this.events.get(event) ?? new Set()).add(run)); },
			off: (event: string, run: (data?: unknown) => void) => { this.events.get(event)?.delete(run); },
			timeout: (ms: number) => ({ emit: (event: string, data: object, answer: (error: unknown, answer?: object) => void) => {
				let open = true;
				const once = (error: unknown, said?: object) => { if (open) answer(error, said); open = false; };
				at(now + ms, () => once(new Error('no answer')));
				emit(event, data, once);
			} })
		};
		const mine = whose;
		whose = this;
		this.voices.begin(now, 2 * delay + 50);
		this.lane = new WabidbVideoLane({
			sessionId: 'channel:one', viewSessionId: this.view, userId: String(id), socket, shared: () => call.shared, listens: () => !!choice.listens, voices: this.voices,
			onVoice: (shape) => { this.shape = shape; },
			onVoiceStuck: (stuck) => { this.stuck = stuck; },
			onScreenSound: (paused) => { if (this.sound !== 'none') this.sound = paused ? 'paused' : 'on'; },
			canSend: () => !choice.older,
			onError: (error) => { throw error; }
		});
		this.shape = this.voices.thin ? 'thin' : 'full';
		if (!choice.older) { if (comes) at(now + 2 * delay + 300, () => this.lane.begin()); else this.lane.begin(); }
		at(now + 7 * id, () => this.speak());
		whose = mine;
	}

	private speak(): void {
		if (this.gone) return;
		const { bytes, ms } = VOICE[this.shape];
		at(now + ms, () => this.speak());
		if (this.choice.listens || (this.shape === 'thin' && this.choice.talks === false && this.quiet++ % ONE_IN)) return;
		if (this.stuck) { for (const other of this.others) if (other !== this) other.missed.push({ at: now, from: this.id, ms }); return; }
		this.say(bytes, ms);
	}
	private playSound(): void {
		if (this.gone || this.sound === 'none') return;
		at(now + VOICE.full.ms, () => this.playSound());
		// The first pieces are the header and go out in any case: so the app knows that there is a sound.
		if (this.sound === 'on' || !this.sounded) { this.say(VOICE.full.bytes, VOICE.full.ms, 'screen'); this.lane.soundWent('x'.repeat(VOICE.full.bytes - 200)); }
		this.sounded = true;
	}
	private say(bytes: number, ms: number, source?: 'screen'): void {
		const sent = now;
		this.up.send(bytes, () => this.handOn({ kind: 'audio', source, sent, bytes, ms }, bytes));
	}

	private serve(event: string, data: any, answer?: (error: unknown, answer?: object) => void): void {
		if (event === 'wabidb-ping') this.down.send(JSON.stringify(data).length + AROUND, () => { for (const run of [...(this.events.get('wabidb-pong') ?? [])]) this.does(() => run(data)); });
		else if (event === 'wabidb-pictures') {
			if (!this.call.serverLeavesOut) return;
			this.leaveOut = data.leaveOut;
			this.down.send(100, () => this.does(() => answer!(null, { ok: true, leaveOut: data.leaveOut })));
		} else if (!this.choice.listens) this.handOn({ ...data, senderSocket: `socket-${this.id}` }, JSON.stringify(data).length + AROUND + 40);
	}
	private handOn(data: any, bytes: number): void {
		const what = data.kind === 'audio' ? data.source && 'screen-sound' : data.payload && (data.source ?? 'camera');
		for (const other of this.others) {
			if (other === this || other.leaveOut.includes(what)) continue;
			const kept = other.down.send(bytes, () => other.does(() => other.gets(data, this)));
			if (!kept && data.ms && !data.source) other.missed.push({ at: now, from: this.id, ms: data.ms });
		}
	}
	private does(run: Run): void { whose = this; run(); }
	private gets(data: any, from: Person): void {
		if (this.gone) return;
		if (data.kind !== 'audio') this.lane.handleRemoteEnvelope(data);
		else {
			if (!data.source) this.heard.push({ at: now, from: from.id, late: now - data.sent - from.up.delay - this.down.delay });
			// Every device has a clock of its own, and an older app does not say when it was.
			this.lane.voiceCame({ payload: 'x'.repeat(data.bytes - 200), source: data.source, userId: String(from.id), ...(!from.choice.older && { at: data.sent + from.id * 1e6 }) }, `socket-${from.id}`);
		}
	}

	/** Their camera is on, or a screen on which something new happens so many times a second. */
	async shows(kind: WabidbVideoSource, { perSecond = kind === 'camera' ? 30 : 10, sound = false, upright = false } = {}): Promise<void> {
		whose = this;
		if (sound) { this.sound = 'on'; this.sounded = false; at(now, () => this.playSound()); }
		if (this.choice.older) this.showsAsBefore(kind);
		else {
			const begins = this.lane.startLocalVideo(kind, kind === 'screen' ? source(1920, 1080, perSecond) : upright ? source(720, 1280, perSecond) : source(1280, 720, perSecond));
			await begins;
		}
		whose = null;
	}
	/** 640 points wide, 24 times a second, whatever becomes of the line. */
	private showsAsBefore(kind: WabidbVideoSource): void {
		const piece = 16 * 1024, words = { sessionId: 'channel:one', userId: String(this.id), kind: 'video', source: kind, codec: 'vp8', width: 640, height: 360 };
		let seq = 0;
		const show = () => {
			if (this.gone) return;
			at(now + 1000 / 24, show);
			const keyFrame = seq % 72 === 0, bytes = new Uint8Array(keyFrame ? 24_000 : 2_100), chunkCount = Math.ceil(bytes.length / piece);
			new DataView(bytes.buffer).setUint32(0, now);
			bytes.set([this.id, KINDS.indexOf(kind), 640 >> 8, 640 & 255], 4);
			for (let chunkIndex = 0; chunkIndex < chunkCount; chunkIndex++) {
				const data = { ...words, seq, chunkIndex, chunkCount, keyFrame, payload: btoa(String.fromCharCode(...bytes.subarray(chunkIndex * piece, (chunkIndex + 1) * piece))) };
				this.up.send(data.payload.length + 300, () => this.serve('wabidb-media', data));
			}
			seq++;
		};
		at(now, show);
	}
	hides(kind: WabidbVideoSource): void {
		if (kind === 'screen') this.sound = 'none';
		this.lane.stopLocalVideoSource(kind);
	}

	/** Somebody else comes into the call that this person is in. */
	brings(choice: Choice): Person {
		const one = new Person(this.others, Math.max(...this.others.map(({ id }) => id)) + 1, this.call, choice, true);
		for (const other of this.others) at(now + other.down.delay, () => other.does(() => other.lane.somebodyCame()));
		this.others.push(one);
		inCall.push(one);
		return one;
	}

	/** What stands on their screen about their own picture, what they do without because of their own line, or about somebody else's. */
	word(kind: WabidbVideoSource | 'pictures' | 'cameras' | 'sound' | 'voice', of?: Person): string | null {
		return get(wabidbPictureTrouble).get(this.view)?.get(of ? `user-${of.id}:${kind}` : `own:${kind}`) ?? null;
	}
	get voice(): Shape { return this.shape; }
	get plays(): 'none' | 'on' | 'paused' { return this.sound; }

	leave(): void {
		this.gone = true;
		this.others.splice(this.others.indexOf(this), 1);
		this.lane.stopAll();
	}
}

interface CallOf { shared: boolean; serverLeavesOut: boolean }

/** A call of these people, who have been in it for five seconds. `shared`: a voice room or a group. `dice`: another number, and
 *  other packets get lost. */
export function callOf<Name extends string>(people: Record<Name, Choice>, { shared = Object.keys(people).length > 2, serverLeavesOut = true, dice = 1 } = {}): Record<Name, Person> {
	seed = dice;
	const all: Person[] = [], call = { shared, serverLeavesOut };
	const named = Object.fromEntries((Object.entries(people) as [Name, Choice][]).map(([name, choice], i) => {
		all.push(new Person(all, i + 1, call, choice));
		return [name, all[i]];
	})) as Record<Name, Person>;
	inCall.push(...all);
	until(now + 5_000);
	return named;
}
const inCall: Person[] = [];

/** So many seconds of the call go by. What somebody heard and saw meanwhile. */
export function go(seconds: number) {
	const from = now;
	until(now + seconds * 1000);
	const to = now;
	return {
		/** How many ms the words came later than on a free line: mostly, one in twenty even later, and at most. `missed`: seconds
		 *  of what was said that never came. */
		hears(who: Person, whom?: Person) {
			const late = who.heard.filter((one) => one.at > from && one.at <= to && (!whom || one.from === whom.id)).map((one) => one.late).sort((a, b) => a - b);
			const of = (part: number) => Math.round(late[Math.min(late.length - 1, Math.floor(late.length * part))] ?? Infinity);
			const missed = who.missed.filter((one) => one.at > from && one.at <= to && (!whom || one.from === whom.id)).reduce((sum, { ms }) => sum + ms, 0) / 1000;
			return { mostly: of(0.5), oneInTwenty: of(0.95), most: of(1), pieces: late.length, missed: Math.round(missed * 10) / 10 };
		},
		/** The pictures of somebody: how many a second, how wide mostly, the longest time without a new one in ms, and how old they were. */
		sees(who: Person, whom: Person, kind: WabidbVideoSource = 'camera') {
			const all = who.seen.filter((one) => one.at > from && one.at <= to && one.from === whom.id && one.kind === kind);
			const middle = (of: number[]) => of.sort((a, b) => a - b)[of.length >> 1] ?? 0, when = [from, ...all.map((one) => one.at), to];
			return {
				perSecond: Math.round(all.length / seconds * 10) / 10, wide: middle(all.map((one) => one.width)), old: Math.round(middle(all.map((one) => one.old))),
				without: Math.round(Math.max(...when.slice(1).map((time, i) => time - when[i])))
			};
		}
	};
}

/** Everybody hangs up. Whatever still rings after that has been forgotten. */
export function hangUp(): number {
	for (const one of inCall.splice(0)) if (!one.choice.older) one.leave(); else (one as any).gone = true;
	until(now + 10_000);
	dues.length = 0;
	return timers.size;
}

const page = globalThis as any, before = new Map<string, unknown>();
let clock: PropertyDescriptor | undefined;
export function madeUpTime(): void {
	const mine: Record<string, unknown> = {
		setTimeout: (run: Run, ms = 0) => timer(run, ms, false), setInterval: (run: Run, ms = 0) => timer(run, ms, true), clearTimeout: stopTimer, clearInterval: stopTimer,
		Worker, VideoEncoder, VideoDecoder, document: documentOf(),
		VideoFrame: class { timestamp: number; constructor(_canvas: unknown, { timestamp }: { timestamp: number }) { this.timestamp = timestamp; } close() {} },
		EncodedVideoChunk: class { constructor(what: object) { Object.assign(this, what); } }
	};
	for (const [name, one] of Object.entries(mine)) { before.set(name, page[name]); page[name] = one; }
	clock = Object.getOwnPropertyDescriptor(performance, 'now');
	Object.defineProperty(performance, 'now', { configurable: true, writable: true, value: () => now });
	before.set('info', console.info);
	console.info = () => {};
}
export function realTime(): void {
	console.info = before.get('info') as typeof console.info;
	before.delete('info');
	for (const [name, one] of before) page[name] = one;
	if (clock) Object.defineProperty(performance, 'now', clock); else delete (performance as any).now;
}
