/** The mark on somebody who speaks. */
import { afterAll, expect, mock, setSystemTime, test } from 'bun:test';
import { get, type Readable } from 'svelte/store';

const timers: (() => void)[] = [];
const look = () => timers.forEach((run) => run());
(globalThis as any).window ??= {};
const { setInterval: before } = window;
window.setInterval = ((run: () => void) => timers.push(run)) as never;
let loud = false;
mock.module('./audioCapture', () => ({ ensureSpeakingAudioContext: () => ({
	resume: async () => {},
	createMediaStreamSource: () => ({ connect() {}, disconnect() {} }),
	createAnalyser: () => ({ frequencyBinCount: 8, disconnect() {}, getByteTimeDomainData: (data: Uint8Array) => data.fill(loud ? 255 : 128) })
}) }));
const { notifyRelayAudioActivity, startLocalSpeakingMonitor, startRemoteSpeakingMonitor, stopLocalSpeakingMonitor } = await import('./callingAudioMonitors');
const { isLocalSpeaking, isMuted, speakingUsers } = await import('./callingStateStores');
afterAll(() => { window.setInterval = before; setSystemTime(); });

/** What the screens are told about one mark while something goes on. */
function told<T>(store: Readable<T>, marked: (value: T) => boolean, act: (at: (ms: number) => void) => void): boolean[] {
	const seen: boolean[] = [], start = Date.now();
	const stop = store.subscribe((value) => seen.push(marked(value)));
	act((ms) => { setSystemTime(new Date(start + ms)); look(); });
	stop();
	return seen;
}

test('is under the name the lists of people use, comes once and goes when the voice stops', () => {
	expect(told(speakingUsers, (users) => users.has('user-2'), (at) => {
		for (let piece = 0; piece < 25; piece++) notifyRelayAudioActivity('2'); // the server names people by number
		at(600);
		expect(get(speakingUsers).has('user-2')).toBe(true);
		at(800);
	})).toEqual([false, true, false]);
});

test('holds while one voice comes both ways and only one of them is played', () => {
	const track = { readyState: 'live', enabled: false, muted: false };
	startRemoteSpeakingMonitor('user-3', { getAudioTracks: () => [track] } as never);
	expect(told(speakingUsers, (users) => users.has('user-3'), (at) => {
		for (let ms = 0; ms < 3000; ms += 120) { notifyRelayAudioActivity('3'); at(ms); }
	})).toEqual([false, true]);
	// The server falls silent and the direct connection takes over. Between two words the mark stays.
	track.enabled = true;
	expect(told(speakingUsers, (users) => users.has('user-3'), (at) => {
		for (let ms = 0; ms < 3000; ms += 120) { loud = ms % 480 === 0; at(ms); }
		loud = false;
		at(4000);
	})).toEqual([true, false]);
});

test('the own mark stays between two words, too, and goes at once with the microphone', () => {
	startLocalSpeakingMonitor({ getAudioTracks: () => [{ readyState: 'live', enabled: true, muted: false }] } as never);
	expect(told(isLocalSpeaking, Boolean, (at) => {
		for (let ms = 0; ms < 3000; ms += 120) { loud = ms % 480 === 0; at(ms); }
		loud = false;
		at(4000);
	})).toEqual([false, true, false]);
	loud = true;
	look();
	isMuted.set(true);
	look();
	expect(get(isLocalSpeaking)).toBe(false);
	// Nothing is left of the words from before.
	loud = false;
	isMuted.set(false);
	look();
	expect(get(isLocalSpeaking)).toBe(false);
	stopLocalSpeakingMonitor();
});
