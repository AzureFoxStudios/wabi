import { afterAll, expect, setSystemTime, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

/**
 * A voice on its way from a mouth to an ear: the app's own relay at both ends, with the recorder, the encoder, the decoder
 * and the player that it ships. Made up are only the clock, the sound card and the network. Real people and devices: no.
 */
const RATE = 48_000, STEP = 128;
/** Until a message of a sound thread has its turn in the page, and a packet to the other end: always in order. */
const TURN_MS = 6, WAY_MS = 60, SHAKES_MS = 20;

let steps = 0, sound: (at: number) => number = () => 0;
const now = () => steps * STEP / RATE * 1000;
let due: { at: number; run: () => void }[] = [];
const later = (wait: number, run: () => void) => { due.push({ at: now() + wait, run }); };
let every: { ms: number; run: () => void }[] = [];

class Sound {
	to = new Set<Sound>();
	gain = { value: 1, setTargetAtTime() {}, cancelScheduledValues() {}, linearRampToValueAtTime() {} };
	pan = this.gain;
	connect(node: Sound) { this.to.add(node); return node; }
	disconnect() { this.to.clear(); }
	hear(block: Float32Array) { for (const node of this.to) node.hear(block); }
}
class Analyser extends Sound {
	fftSize = 2048;
	private blocks: Float32Array[] = [];
	override hear(block: Float32Array) {
		this.blocks.push(block);
		if (this.blocks.length > this.fftSize / STEP) this.blocks.shift();
	}
	getFloatTimeDomainData(into: Float32Array) {
		into.fill(0);
		this.blocks.toReversed().forEach((block, nth) => { if ((nth + 1) * STEP <= into.length) into.set(block, into.length - (nth + 1) * STEP); });
	}
}

/** The scripts of the sound threads, each loaded once for the page as in a browser. */
const kinds = new Map<string, new () => any>(), loaded = new Set<string>();
let farEnd: any;
class Processor { port = farEnd; }
async function addModule(url: string | URL) {
	const file = String(url).split('/').at(-1)!;
	if (loaded.has(file)) return;
	loaded.add(file);
	const from = file.startsWith('encoder') ? new URL(`../../node_modules/opus-recorder/dist/${file}`, import.meta.url) : new URL(file, import.meta.url);
	new Function('AudioWorkletProcessor', 'registerProcessor', 'sampleRate', 'process', 'window', 'importScripts', readFileSync(from, 'utf8'))(
		Processor, (name: string, kind: new () => any) => kinds.set(name, kind), RATE);
}
const worklets = new Set<Worklet>(), microphones = new Set<Sound>();
class Worklet extends Sound {
	readonly port: any;
	readonly played: Float32Array[] = [];
	private readonly processor: any;
	private comes: Float32Array | null = null;
	constructor(_context: unknown, readonly name: string) {
		super();
		const listeners = new Set<(event: object) => void>();
		const far: any = { onmessage: null, postMessage: (data: unknown) => later(TURN_MS, () => { this.port.onmessage?.({ data }); for (const run of [...listeners]) run({ data }); }) };
		this.port = {
			onmessage: null, start() {}, postMessage: (data: unknown) => later(0, () => far.onmessage({ data })),
			addEventListener: (_what: string, run: () => void) => listeners.add(run), removeEventListener: (_what: string, run: () => void) => listeners.delete(run)
		};
		farEnd = far;
		this.processor = new (kinds.get(name)!)();
		worklets.add(this);
	}
	override hear(block: Float32Array) { this.comes = block; }
	render() {
		const output = new Float32Array(STEP);
		if (this.processor.process([this.comes ? [this.comes] : []], [[output]]) === false) worklets.delete(this);
		this.comes = null;
		if (this.name === 'wabidb-audio-playback') this.played.push(output);
	}
}
class Context extends Sound {
	state = 'running'; sampleRate = RATE; destination = new Sound(); audioWorklet = { addModule };
	get currentTime() { return now() / 1000; }
	createGain() { return new Sound(); }
	createStereoPanner() { return new Sound(); }
	createAnalyser() { return new Analyser(); }
	createMediaStreamSource(mediaStream: MediaStream) {
		const microphone = Object.assign(new Sound(), { context: this, mediaStream });
		microphones.add(microphone);
		return microphone;
	}
	async resume() {}
	async close() {}
}

/** Decoders take a moment to load, and the app makes them in the middle of a call. */
const decoders: any[] = [];
async function loadDecoder() {
	const root = new URL('../../node_modules/opus-recorder/dist/', import.meta.url);
	const scope: any = { console, setTimeout, clearTimeout, WebAssembly, atob, close() {}, postMessage() {}, wasmBytes: new Uint8Array(readFileSync(new URL('decoderWorker.min.wasm', root))) };
	scope.self = scope;
	runInNewContext('var Module={wasmBinary:wasmBytes};\n' + readFileSync(new URL('decoderWorker.min.js', root), 'utf8'), scope);
	await scope.Module.mainReady;
	decoders.push(scope);
}
class DecoderWorker {
	onmessage = (_event: object) => {};
	private readonly scope = decoders.pop();
	/** The page gets a copy of its own, as from a real worker: its arrays are not those of the decoder. */
	constructor() { this.scope.postMessage = (data: unknown) => later(TURN_MS, () => this.onmessage({ data: Array.isArray(data) ? data.map((channel) => new Float32Array(channel)) : data })); }
	postMessage(data: unknown) { this.scope.onmessage({ data }); }
	terminate() {}
}

const names = ['window', 'AudioContext', 'AudioWorkletNode', 'Worker', 'MediaStream'] as const, page: any = globalThis, before = names.map((name) => page[name]);
page.AudioContext = Context;
page.AudioWorkletNode = Worklet;
page.Worker = DecoderWorker;
page.MediaStream = class { constructor(private readonly tracks: object[] = []) {} getAudioTracks() { return this.tracks; } };
page.window = { AudioContext: Context, setInterval: (run: () => void, ms: number) => { every.push({ ms, run }); return run; }, clearInterval: (which: () => void) => { every = every.filter(({ run }) => run !== which); } };
Object.defineProperty(page.navigator, 'mediaDevices', { configurable: true, value: { getUserMedia() { throw new Error('the relay never opens a microphone'); } } });
// The recorder looks for the browser's parts while it loads.
const { WabidbMediaRelay } = await import('./wabidbMediaRelay');
const { sweepParkedStreamSources } = await import('./streamSourceRetire');

const track = { kind: 'audio', readyState: 'live', enabled: true };
afterAll(() => {
	track.readyState = 'ended';
	sweepParkedStreamSources();
	setSystemTime();
	names.forEach((name, i) => { page[name] = before[i]; });
	delete page.navigator.mediaDevices;
});

const began = Date.now();
/** The page has its turn: whatever waits for a promise goes on. */
async function turn() { for (let n = 0; n < 12; n++) await Promise.resolve(); }
async function go(ms: number) {
	for (const end = now() + ms; now() < end;) {
		const block = Float32Array.from({ length: STEP }, (_, i) => sound(steps * STEP + i));
		for (const microphone of microphones) microphone.hear(block);
		for (const worklet of [...worklets]) worklet.render();
		const last = now();
		steps++;
		const ripe = due.filter(({ at }) => at <= now()).toSorted((a, b) => a.at - b.at);
		due = due.filter(({ at }) => at > now());
		await turn();
		for (const { run } of ripe) { run(); await turn(); }
		for (const { ms: apart, run } of every) if (Math.floor(now() / apart) > Math.floor(last / apart)) { setSystemTime(new Date(began + now())); run(); }
	}
}

/** Two people in a call. What the one says into the microphone comes out of the player of the other. */
async function call(says: (at: number) => number) {
	sound = says;
	due = [];
	every = [];
	worklets.clear();
	microphones.clear();
	await loadDecoder();
	const errors: Error[] = [], gone: string[] = [], sent: { at: number; seq: number }[] = [];
	const ends = ['mouth', 'ear'].map((id) => Object.assign(new EventEmitter(), { id, connected: true }));
	let seed = 1, arrives = 0;
	const socket = (end: number) => {
		const { id, on, off } = ends[end], other = ends[1 - end];
		return { id, connected: true, on: on.bind(ends[end]), off: off.bind(ends[end]), emit: (event: string, data: any) => {
			if (data.kind === 'audio') sent.push({ at: now(), seq: data.seq });
			arrives = Math.max(arrives, now() + WAY_MS + (seed = seed * 16807 % 2147483647) / 2147483647 * SHAKES_MS);
			later(arrives - now(), () => other.emit(event, { ...data, senderSocket: id }));
		} };
	};
	const relays = [0, 1].map((end) => new WabidbMediaRelay({ sessionId: 'channel:one', userId: String(end + 1), socket: socket(end), capture: end === 0,
		onError: (error) => errors.push(error), onRemoteAudioUnavailable: (who) => gone.push(who) }));
	let on = false;
	const ready = Promise.all(relays.map(async (relay) => { await relay.start({ getAudioTracks: () => [track] } as any); await relay.setRoomReady(true); })).finally(() => { on = true; });
	for (let n = 0; n < 100 && !on; n++) await go(5);
	await ready;
	const [mouth, ear] = relays;
	return {
		mouth, sent,
		/** Whether anything was to be heard, for every 5 ms since the first sound. */
		heard(from = 0.05) {
			const samples = [...worklets].filter(({ name }) => name === 'wabidb-audio-playback').flatMap(({ played }) => played.flatMap((block) => [...block]));
			const loud = Array.from({ length: Math.floor(samples.length / 240) }, (_, i) => samples.slice(i * 240, i * 240 + 240).some((sample) => Math.abs(sample) > from));
			return loud.slice(loud.indexOf(true), loud.lastIndexOf(true) + 1);
		},
		/** They hang up. What went wrong until then. */
		end() {
			const wrong = { errors: [...errors], gone: [...gone], gaps: ear.getDiagnostics().playbackGaps };
			for (const relay of relays) relay.stop();
			return wrong;
		}
	};
}

/** How long each stretch of sound was, and of silence between them, in ms. A hole of 5 ms is none: Opus itself leaves
 *  one now and then in a thin voice, and the shortest piece that can be missing is much longer. */
function stretches(heard: boolean[]) {
	const all: { loud: boolean; ms: number }[] = [];
	for (const loud of heard.map((loud, i) => loud || !!(heard[i - 1] && heard[i + 1]))) { if (all.at(-1)?.loud === loud) all.at(-1)!.ms += 5; else all.push({ loud, ms: 5 }); }
	return { words: all.filter(({ loud }) => loud).map(({ ms }) => ms), silences: all.filter(({ loud }) => !loud).map(({ ms }) => ms) };
}

const hum = (at: number) => 0.4 * Math.sin(2 * Math.PI * 440 * at / RATE), room = (at: number) => 0.002 * Math.sin(at * at);
/** Words of 0.7 s with a breath of 0.26 s between them. */
const WORD_MS = 700, talk = (at: number) => at / RATE % 0.96 < WORD_MS / 1000 ? hum(at) : room(at);

test('a thin voice for somebody else begins between two words: nobody hears it, whenever it is asked for', async () => {
	for (let at = 0; at < 960; at += 70) { // that is every 10 ms of a piece, thin or full
		const { mouth, heard, end } = await call(talk);
		await go(960 + at);
		mouth.useVoice('thin', true);
		await go(1_500);
		mouth.useVoice('full');
		await go(1_500);
		const { words } = stretches(heard());
		expect(end()).toEqual({ errors: [], gone: [], gaps: 0 });
		expect(words.length).toBeGreaterThan(3);
		// The first and the last may be cut by the beginning and the end of the call.
		for (const word of words.slice(1, -1)) expect(word).toBeWithin(WORD_MS - 20, WORD_MS + 31); // a thin voice fades a little longer
	}
}, 60_000);

test('on the own weak line it changes in the middle of a word: one short silence for the longer reserve, and nothing is lost', async () => {
	for (let at = 0; at < 120; at += 10) {
		let quiet = Infinity;
		const from = steps * STEP, { mouth, heard, end } = await call((sample) => sample < quiet ? hum(sample) : 0);
		await go(900 + at);
		mouth.useVoice('thin');
		await go(900);
		mouth.useVoice('full');
		await go(900);
		quiet = steps * STEP;
		await go(700);
		const { words, silences } = stretches(heard()), said = (quiet - from) / RATE * 1000;
		expect(end().errors).toEqual([]);
		expect(silences.filter((ms) => ms > 20).length).toBeLessThan(2);
		expect(silences.reduce((sum, ms) => sum + ms, 0)).toBeLessThan(170);
		// It began to record a moment after the call did, and each change costs what the page needs to have its turn.
		expect(words.reduce((sum, ms) => sum + ms, 0)).toBeGreaterThan(said - 40 - 2 * TURN_MS - 10);
	}
}, 60_000);

test('who hums on without a pause has the thin voice after two seconds as well', async () => {
	const { mouth, sent, end } = await call(hum);
	await go(500);
	mouth.useVoice('thin', true);
	await go(2_400);
	const before = sent.length;
	await go(1_200);
	expect(end().errors).toEqual([]);
	expect(sent.length - before).toBeWithin(9, 12);
}, 60_000);

test('a thin voice sends hardly anything while nobody speaks, and the next word is whole from its soft beginning on', async () => {
	/** A word every three seconds. For a seventh of it the microphone hears it so softly that it takes it for a pause. */
	const seldom = (at: number) => { const second = at / RATE % 3; return second < 0.7 ? hum(at) * (second < 0.1 ? 0.02 : 1) : 0.0005 * Math.sin(at * at); };
	const { mouth, sent, heard, end } = await call(seldom);
	mouth.useVoice('thin');
	await go(2_000);
	const from = now();
	await go(9_000);
	const late = sent.filter(({ at }) => at > from), { words } = stretches(heard(0.004));
	expect(end()).toEqual({ errors: [], gone: [], gaps: 0 });
	// Three words with what is around them, about ten pieces each, and one a second in between.
	expect(late.length).toBeLessThan(3 * 11 + 9);
	expect(late.map(({ seq }) => seq)).toEqual(late.map((_, i) => late[0].seq + i)); // what stays here is not lost on the way
	for (const word of words.slice(1, -1)) expect(word).toBeWithin(WORD_MS - 20, WORD_MS + 31);
}, 60_000);

test('it may change as often as it likes', async () => {
	const { mouth, heard, end } = await call(hum);
	for (let n = 0; n < 130; n++) for (const shape of ['thin', 'full'] as const) {
		mouth.useVoice(shape);
		await go(150);
	}
	await go(1_000);
	const last = heard().slice(-100);
	expect(end().errors).toEqual([]);
	expect(last.filter(Boolean).length).toBeGreaterThan(95);
}, 60_000);
