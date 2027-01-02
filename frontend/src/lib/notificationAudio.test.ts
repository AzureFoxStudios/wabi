import { afterEach, expect, mock, test } from 'bun:test';

mock.module('$app/environment', () => ({ browser: true }));

/** A context goes on being there for a while after close() was called. */
const contexts: FakeContext[] = [];
class FakeContext {
	state = 'running'; currentTime = 0; destination = {}; closed = false; tones = 0;
	constructor() { contexts.push(this); }
	private knob() { return { value: 0, setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {}, setTargetAtTime() {} }; }
	createGain() { return { gain: this.knob(), connect() {} }; }
	createOscillator() { if (!this.closed) this.tones++; return { type: '', frequency: this.knob(), connect() {}, start() {}, stop() {} }; }
	createBiquadFilter() { return { type: '', frequency: this.knob(), Q: this.knob(), connect() {} }; }
	resume() { return Promise.resolve(); }
	close() { this.closed = true; return Promise.resolve(); }
}
(globalThis as any).window = Object.assign(globalThis.window ?? {}, { AudioContext: FakeContext });
const { playCallRingtone, stopCallRingtone } = await import('./notificationAudio');
afterEach(() => stopCallRingtone());

test('a ringtone tried out while another one plays is heard, and goes on ringing', async () => {
	playCallRingtone('classic-bell', 0.5, null, {} as never);
	stopCallRingtone(); // what the settings do before they play the next one
	playCallRingtone('pulse', 0.5, null, {} as never);
	await Promise.resolve();
	expect(contexts.map(({ closed, tones }) => ({ closed, rang: tones > 0 }))).toEqual([{ closed: true, rang: true }, { closed: false, rang: true }]);
});
