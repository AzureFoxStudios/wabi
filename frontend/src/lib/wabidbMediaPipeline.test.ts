import { afterEach, describe, expect, setSystemTime, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { toBase64 } from './callLock/bytes';
import { A_HEAD, DECODER_GOES_ON } from './oggPages';
import { WabidbMediaRelay } from './wabidbMediaRelay';

const globals = { window: globalThis.window, AudioContext: globalThis.AudioContext, AudioWorkletNode: globalThis.AudioWorkletNode, Worker: globalThis.Worker };
const live: WabidbMediaRelay[] = [];
afterEach(() => { live.splice(0).forEach(relay => relay.stop()); Object.assign(globalThis, globals); });
const tick = async () => { for (let n = 0; n < 40; n++) await Promise.resolve(); };

async function fixture(suspended = false) {
	const workers: any[] = [];
	const worklets: any[] = [];
	const errors: Error[] = [];
	const rendered: string[] = [];
	const unavailable: string[] = [];
	class Node {
		gain = { value: 1, cancelScheduledValues() {}, linearRampToValueAtTime() {} };
		pan = this.gain;
		connect() {} disconnect() {}
	}
	class Context {
		state = suspended ? 'suspended' : 'running'; sampleRate = 48000; currentTime = 0;
		destination = new Node();
		audioWorklet = { addModule: async () => {} };
		createGain() { return new Node(); }
		createStereoPanner() { return new Node(); }
		async close() { this.state = 'closed'; }
		async resume() { if (suspended) await new Promise(() => {}); }
	}
	globalThis.window = { setInterval, clearInterval } as any;
	globalThis.AudioContext = Context as any;
	globalThis.AudioWorkletNode = class extends Node {
		messages: any[] = [];
		port = { onmessage: (_event: any) => {}, postMessage: (data: any) => this.messages.push(data) };
		constructor() { super(); worklets.push(this); }
	} as any;
	globalThis.Worker = class {
		onmessage = (_event: any) => {}; onerror = (_event: any) => {};
		messages: any[] = []; terminated = false;
		constructor(readonly url: string) { workers.push(this); }
		postMessage(data: any) { this.messages.push(data); }
		terminate() { this.terminated = true; }
	} as any;
	const socket = Object.assign(new EventEmitter(), { connected: true, id: 'local' });
	const relay = new WabidbMediaRelay({ sessionId: 'channel:one', userId: '1', socket, capture: false,
		onError: e => errors.push(e), onRemoteAudioReady: userId => rendered.push(userId), onRemoteAudioUnavailable: userId => unavailable.push(userId) });
	live.push(relay);
	await relay.start({ getAudioTracks: () => [] } as any);
	await relay.setRoomReady(true);
	const page = (socketId = 'remote', screen = false, bos = true, userId = '2') => socket.emit('wabidb-media', {
		sessionId: 'channel:one', userId, senderSocket: socketId, kind: 'audio',
		...(screen ? { source: 'screen' } : {}), seq: bos ? 0 : 900, // without a header it is somebody who has been talking for a while
		payload: btoa(String.fromCharCode(79, 103, 103, 83, 0, bos ? 2 : 0))
	});
	return { relay, socket, workers, worklets, errors, page, rendered: () => rendered.length, readyUsers: rendered, unavailable };
}

describe('relay streaming media integration', () => {
	test('autoplay-blocked resume cannot deadlock receive setup or teardown', async () => {
		const f = await fixture(true);
		f.page();
		expect(f.workers).toHaveLength(1);
		f.relay.stop();
		expect(f.workers[0].terminated).toBe(true);
	}, 500);
	test('the sound of the page is woken when it stands still, also after a phone call on an iPhone', async () => {
		for (const [state, tries] of [['running', 0], ['suspended', 1], ['interrupted', 1]] as const) {
			const f = await fixture();
			let woken = 0;
			Object.assign((f.relay as any).audioContext, { state, resume: async () => { woken++; } });
			(f.relay as any).maybeResumeAudioContext();
			expect([state, woken]).toEqual([state, tries]);
			f.relay.stop();
		}
	});
	test('header-only input is not a timeout; all nine PCM outputs reach playback in order', async () => {
		const f = await fixture();
		f.page();
		expect(f.workers[0].messages[0]).toMatchObject({ command: 'init', bufferLength: 960, outputBufferSampleRate: 48000 });
		await tick();
		expect(f.relay.getDiagnostics().decodeFail).toBe(0);
		for (let n = 1; n <= 9; n++) f.workers[0].onmessage({ data: [new Float32Array(960).fill(n)] });
		await tick();
		expect(f.worklets).toHaveLength(1);
		expect(f.worklets[0].messages.map((m: any) => m.pcm[0])).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
		expect(f.relay.getDiagnostics().playedChunks).toBe(0);
		expect(f.rendered()).toBe(0); // queued or decoded is not rendered
		for (let n = 0; n < 25; n++) f.worklets[0].port.onmessage({ data: { type: 'rendered', samples: 960 } });
		expect(f.rendered()).toBe(1);
		expect(f.readyUsers).toEqual(['user-2']);
	});
	test('same-account devices and screen sound have independent decoders', async () => {
		const f = await fixture();
		f.page('device-a'); f.page('device-b'); f.page('device-a', true);
		expect(f.workers).toHaveLength(3);
		f.workers[2].onmessage({ data: [new Float32Array([0.2, 0.4]), new Float32Array([0.6, 0.8])] });
		await tick();
		expect(f.worklets[0].messages[0].pcm[0]).toBeCloseTo(0.4);
		expect(f.worklets[0].messages[0].pcm).toHaveLength(2); // downmix, not concatenate
		for (let n = 0; n < 8; n++) f.worklets[0].port.onmessage({ data: { type: 'rendered', samples: 960 } });
		expect(f.rendered()).toBe(0); // screen alone cannot retire microphone fallback
	});
	test('screen and other peers cannot prime microphone readiness; each peer needs 500ms', async () => {
		const f = await fixture();
		f.page('a'); f.page('b', false, true, '3'); f.page('screen', true);
		for (const worker of f.workers) worker.onmessage({ data: [new Float32Array(960)] });
		await tick();
		const render = (index: number, samples: number) => f.worklets[index].port.onmessage({ data: { type: 'rendered', samples } });
		render(2, 48000); // a whole second of screen sound proves no mic
		render(0, 24000);
		expect(f.readyUsers).toEqual(['user-2']);
		render(1, 128);
		expect(f.readyUsers).toEqual(['user-2']);
		render(1, 24000 - 128);
		expect(f.readyUsers).toEqual(['user-2', 'user-3']);
		render(0, 24000);
		expect(f.readyUsers).toHaveLength(2);
	});
	test('stalled playback and room loss revoke readiness, then require new render evidence', async () => {
		const f = await fixture();
		f.page(); f.workers[0].onmessage({ data: [new Float32Array(960)] });
		await tick();
		const render = () => f.worklets[0].port.onmessage({ data: { type: 'rendered', samples: 24000 } });
		render();
		(f.relay as any).lastRenderedAt.set('2', Date.now() - 2001);
		(f.relay as any).checkPlaybackHealth();
		expect(f.unavailable).toEqual(['user-2']);
		render();
		expect(f.readyUsers).toEqual(['user-2', 'user-2']);
		await f.relay.setRoomReady(false);
		expect(f.unavailable).toHaveLength(2);
		render();
		expect(f.readyUsers).toHaveLength(2);
	});
	test('says whose voice comes out of here: silence changes nothing, but a room that is gone and pieces that nobody hears do', async () => {
		const f = await fixture(), hears = (early = false) => f.relay.hears('user-2', early), later = (ms: number) => setSystemTime(new Date(Date.now() + ms));
		const met: string[] = [], here = (userId: string) => f.socket.emit('wabidb-media', { sessionId: 'channel:one', userId, senderSocket: 'remote', kind: 'video', seq: 0, payload: '', ended: true, here: 'yes' });
		Object.assign(f.relay, { onPersonHeard: (user: string) => met.push(user) }); // as in a group
		expect([hears(), hears(true), f.relay.has('user-2'), f.relay.silent('user-2')]).toEqual([false, false, false, true]);
		here('2');
		expect([hears(), hears(true), f.relay.has('user-2'), f.relay.silent('user-2')]).toEqual([false, true, true, false]);
		f.page(); f.workers[0].onmessage({ data: [new Float32Array(960)] });
		await tick();
		const render = () => f.worklets[0].port.onmessage({ data: { type: 'rendered', samples: 24000 } });
		render();
		expect([hears(), f.relay.hears('3'), f.relay.has('user-2')]).toEqual([true, false, true]);
		later(60_000);
		expect(hears()).toBe(true);
		await f.relay.setRoomReady(false);
		expect([hears(), hears(true)]).toEqual([false, false]);
		await f.relay.setRoomReady(true);
		expect(hears()).toBe(true);
		f.page('remote', false, false);
		later(1_900);
		expect(hears()).toBe(true);
		later(200);
		expect([hears(), hears(true)]).toEqual([false, false]);
		render();
		expect(hears()).toBe(true);

		// Gone, and back again.
		expect(f.relay.silent('user-2')).toBe(false);
		later(2_500);
		expect(f.relay.silent('user-2')).toBe(true);
		f.relay.forget('2');
		expect([hears(), hears(true), f.relay.has('user-2')]).toEqual([false, false, false]);
		here('2'); here('2');
		expect([hears(), hears(true), met]).toEqual([false, true, ['user-2', 'user-2']]);
		// However soon that was: what came out of here before proves nothing, half a second of the new sound does.
		f.page('remote-again'); f.workers[1].onmessage({ data: [new Float32Array(960)] });
		await tick();
		f.worklets[1].port.onmessage({ data: { type: 'rendered', samples: 23999 } });
		expect([hears(), f.readyUsers, f.unavailable]).toEqual([false, ['user-2', 'user-2'], ['user-2', 'user-2']]);
		f.worklets[1].port.onmessage({ data: { type: 'rendered', samples: 1 } });
		expect([hears(), f.readyUsers]).toEqual([true, ['user-2', 'user-2', 'user-2']]);
		setSystemTime();
	});
	test('encoder restart and teardown invalidate late worker output', async () => {
		const f = await fixture();
		f.page();
		const old = f.workers[0];
		f.page();
		expect(old.terminated).toBe(true);
		old.onmessage({ data: [new Float32Array(960)] });
		await tick();
		expect(f.worklets).toHaveLength(0);
		f.workers[1].onmessage({ data: [new Float32Array(960)] });
		f.relay.stop();
		await tick();
		expect(f.worklets).toHaveLength(0);
		expect(f.socket.listenerCount('wabidb-media')).toBe(0);
	});
	test('the player of a voice ends with the call, and that of an earlier connection when the same person is back over a new one', async () => {
		const f = await fixture(), later = (ms: number) => setSystemTime(new Date(Date.now() + ms));
		const plays = async (decoder: any) => { decoder.onmessage({ data: [new Float32Array(960)] }); await tick(); };
		const speaks = async (socketId: string, screen = false, userId = '2') => { f.page(socketId, screen, true, userId); await plays(f.workers.at(-1)); };
		const over = () => f.worklets.map(({ messages }) => messages.some(({ type }: any) => type === 'end'));
		await speaks('first'); await speaks('first', true); await speaks('cat', false, '3');
		later(59_000);
		await speaks('second');
		expect(over()).toEqual([false, false, false, false]);
		later(2_000);
		await speaks('third');
		// Not the sound of a screen, which can rest for longer, and nobody else's: they may only be muted.
		expect(over()).toEqual([true, false, false, false, false]);

		// It goes on after all, and without a header: this person was deafened all the time, and got nothing of it.
		const [first] = f.workers, decoded = () => first.messages.filter(({ command }: any) => command === 'decode').length, before = decoded();
		f.page('first', false, false);
		await plays(first);
		expect([decoded() - before, over()]).toEqual([1, [true, false, false, false, false, false]]);

		// Somebody whose connection breaks again and again leaves three decoders behind at most, beside the one that is heard.
		for (const again of ['4', '5', '6', '7']) { later(61_000); await speaks(again); }
		expect(f.workers.filter(({ terminated }) => terminated)).toHaveLength(f.workers.length - (1 + 3) - 2);
		f.relay.stop();
		expect([over().every(Boolean), f.workers.every(({ terminated }) => terminated)]).toEqual([true, true]);
		setSystemTime();
	});
	test('a voice that goes on in another shape keeps its decoder and what is still to be heard', async () => {
		const f = await fixture();
		const piece = (seq: number, words = {}) => f.socket.emit('wabidb-media', { sessionId: 'channel:one', userId: '2', senderSocket: 'remote', kind: 'audio', seq,
			payload: btoa(String.fromCharCode(79, 103, 103, 83, 0, seq ? 0 : 2)), ...words });
		piece(0); piece(1);
		f.workers[0].onmessage({ data: [new Float32Array(960)] });
		await tick();
		piece(0, { goesOn: true, pieceMs: 120 }); piece(1);
		expect([f.workers.length, f.workers[0].terminated]).toEqual([1, false]);
		expect(f.workers[0].messages.filter((m: any) => m.command === 'decode')).toHaveLength(4);
		expect(f.worklets[0].messages.slice(1)).toEqual([{ type: 'pieces', ms: 120 }]);
		piece(0); // somebody who begins anew: another microphone, or a new connection
		expect([f.workers.length, f.workers[0].terminated]).toEqual([2, true]);
		expect(f.worklets[0].messages.slice(2)).toEqual([{ type: 'reset' }, { type: 'pieces', ms: 40 }]);

		// Somebody whose voice is thin from the beginning: the player is there only when there is something to play.
		piece(0, { senderSocket: 'another', pieceMs: 120 });
		f.workers[2].onmessage({ data: [new Float32Array(960)] });
		await tick();
		expect(f.worklets[1].messages[0]).toEqual({ type: 'pieces', ms: 120 });
	});
	test('pieces that the server swapped reach the decoder in their order, and a thin voice is gone only after four seconds', async () => {
		const f = await fixture();
		for (const seq of [0, 1, 2, 4, 3, 5]) f.socket.emit('wabidb-media', { sessionId: 'channel:one', userId: '2', senderSocket: 'remote', kind: 'audio', seq,
			payload: btoa(String.fromCharCode(79, 103, 103, 83, 0, seq ? 0 : 2, seq)), ...(!seq && { pieceMs: 120 }) });
		expect(f.workers[0].messages.filter((m: any) => m.command === 'decode').map((m: any) => m.pages[6])).toEqual([0, 1, 2, 3, 4, 5]);
		f.workers[0].onmessage({ data: [new Float32Array(960)] });
		await tick();
		f.worklets[0].port.onmessage({ data: { type: 'rendered', samples: 24000 } });
		for (const [ago, gone] of [[3_900, 0], [4_100, 1]]) {
			(f.relay as any).lastRenderedAt.set('2', Date.now() - ago);
			(f.relay as any).checkPlaybackHealth();
			expect(f.unavailable).toHaveLength(gone);
		}
	});
	test('the own voice says when it goes on in another shape; what cannot get out is dropped, but never a header', async () => {
		const f = await fixture(), captures: { emit: (page: Uint8Array, seq: number, goesOn?: boolean) => void; shape?: string; inAPause?: boolean }[] = [], sent: any[] = [];
		const live = { getAudioTracks: () => [{ readyState: 'live', enabled: true }] };
		Object.assign(f.relay as any, { localStream: live,
			micCapture: { start: async (_context: any, _track: any, emit: any, shape: any, inAPause: any) => { captures.push({ emit, shape, inAPause }); }, stop() {} },
			screenCapture: { start: async (_context: any, _track: any, emit: any) => { captures.push({ emit }); }, stop() {} } });
		f.socket.on('wabidb-media', ({ seq, goesOn, pieceMs, source }: any) => sent.push([seq, goesOn, pieceMs, source]));
		const pieces = ({ emit }: (typeof captures)[number], goesOn = false) => { sent.length = 0; for (const seq of [0, 1, 2]) emit(new Uint8Array(1), seq, goesOn && !seq); return sent; };
		await f.relay.setCapture(true);
		expect(pieces(captures[0])).toEqual([[0, undefined, undefined, undefined], [1, undefined, undefined, undefined], [2, undefined, undefined, undefined]]);
		f.relay.useVoice('thin', true);
		await tick();
		expect([captures[1].shape, captures[1].inAPause]).toEqual(['thin', true]);
		expect(pieces(captures[1], true)[0]).toEqual([0, true, 120, undefined]);
		f.relay.holdVoice(true);
		f.relay.pauseScreenAudio(true);
		await f.relay.startScreenAudioCapture(live as any);
		expect(pieces(captures[1]).map(([seq]) => seq)).toEqual([0, 1]);
		expect(pieces(captures[2]).map(([seq, , , source]) => [seq, source])).toEqual([[0, 'screen'], [1, 'screen']]);
		f.relay.holdVoice(false);
		expect(pieces(captures[1])).toHaveLength(3);
	});
	test('another shape that fails is tried again after a while, and not after the call', async () => {
		const f = await fixture(), asked: string[] = [], later: (() => void)[] = [], wait = globalThis.setTimeout;
		Object.assign(f.relay as any, { captureEnabled: true, localStream: { getAudioTracks: () => [{ readyState: 'live', enabled: true }] },
			micCapture: { start: async (_context: any, _track: any, _emit: any, shape: any) => { asked.push(shape); if (asked.length < 3) throw new Error('no encoder'); }, stop() {} } });
		globalThis.setTimeout = ((run: () => void) => later.push(run)) as any;
		try {
			f.relay.useVoice('thin');
			await tick();
			later.shift()!();
			await tick();
			later.shift()!();
			await tick();
			expect([asked, later, f.errors.length]).toEqual([['thin', 'thin', 'thin'], [], 2]);
		} finally { globalThis.setTimeout = wait; }
	});
	test('a voice whose head is gone gets one of ours, but old sound that a server kept is not played', async () => {
		const f = await fixture(), sound = btoa('OggS\0\0' + '\0'.repeat(20) + '\x01\x03abc');
		const piece = (seq: number) => f.socket.emit('wabidb-media', { sessionId: 'channel:one', userId: '2', senderSocket: 'remote', kind: 'audio', seq, payload: sound });
		piece(0);
		piece(1);
		expect([f.workers.length, f.relay.getDiagnostics().droppedHeaderless]).toEqual([0, 2]);
		piece(900);
		piece(901);
		expect(f.workers).toHaveLength(1);
		const [init, head, ...played] = f.workers[0].messages;
		expect([init.command, head.pages, f.relay.getDiagnostics().droppedHeaderless]).toEqual(['init', A_HEAD, 2]);
		expect(played.map(({ command, pages }: any) => [command, new DataView(pages.buffer).getUint32(18, true) > 1])).toEqual([['decode', true], ['decode', true]]);
	});
	test('without a lock of its own, locked pieces are no fault here, and the voice that comes in the open behind them gets a decoder of its own', async () => {
		const f = await fixture();
		for (let seq = 0; seq < 20; seq++) {
			f.socket.emit('wabidb-media', { sessionId: 'channel:one', userId: '2', senderSocket: 'remote', kind: 'audio', seq, payload: toBase64(crypto.getRandomValues(new Uint8Array(120))), lock: 1 });
		}
		await tick();
		expect([f.workers.length, f.relay.getDiagnostics().decodeFail, f.errors, f.rendered()]).toEqual([1, 0, [], 0]);
		f.page();
		expect(f.workers.map(({ terminated }) => terminated)).toEqual([true, false]);
		const [init, head] = f.workers[1].messages;
		expect([init.command, String.fromCharCode(...head.pages.subarray(0, 4))]).toEqual(['init', 'OggS']);
		expect(head.pages).not.toEqual(A_HEAD);
	});
	test('a decoder comes with the line that lets it go on after a page that is no sound', async () => {
		const f = await fixture();
		f.page();
		expect(await (await fetch(f.workers[0].url)).text()).toEndWith(DECODER_GOES_ON);
	});
	test('socket loss immediately closes the emission gate', async () => {
		const f = await fixture();
		let sent = 0;
		f.socket.on('wabidb-media', () => sent++);
		await f.relay.setRoomReady(true);
		(f.relay as any).emitAudio(new Uint8Array(1), 0);
		f.socket.emit('disconnect');
		(f.relay as any).emitAudio(new Uint8Array(1), 1);
		expect(sent).toBe(1);
	});
});
