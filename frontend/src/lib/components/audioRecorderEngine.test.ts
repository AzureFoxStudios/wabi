import { expect, test } from 'bun:test';
import { computeLevel, startRecording } from './audioRecorderEngine';

test('silence is an empty meter and a loud signal a full one', () => {
	expect(computeLevel(new Uint8Array(512).fill(128))).toBe(0);
	expect(computeLevel(Uint8Array.from({ length: 512 }, (_, i) => (i % 2 ? 255 : 1)))).toBe(1);
	const quiet = computeLevel(Uint8Array.from({ length: 512 }, (_, i) => (i % 2 ? 132 : 124)));
	expect(quiet).toBeGreaterThan(0.05);
	expect(quiet).toBeLessThan(0.3);
});

test('stopping lets the microphone go and stops the clock before the preview', async () => {
	const kept = { navigator: globalThis.navigator, window: (globalThis as any).window, MediaRecorder: (globalThis as any).MediaRecorder };
	const track = { stopped: false, stop() { this.stopped = true; } };
	const running = new Set<number>();
	let next = 1;
	const realClear = globalThis.clearInterval;
	class Recorder {
		static isTypeSupported() { return true; }
		state = 'inactive'; mimeType = 'audio/webm';
		ondataavailable: ((event: { data: Blob }) => void) | null = null;
		onstop: (() => void) | null = null;
		start() { this.state = 'recording'; }
		stop() { this.state = 'inactive'; this.ondataavailable?.({ data: new Blob(['sound']) }); this.onstop?.(); }
	}
	try {
		Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [track] }) } } });
		(globalThis as any).window = { setInterval: () => { running.add(next); return next++; } };
		(globalThis as any).clearInterval = (id: number) => running.delete(id);
		(globalThis as any).MediaRecorder = Recorder;
		let completed = false;
		const { recorder } = await startRecording({ deviceId: '', t: (key) => key, onStateChange() {}, onDurationTick() {}, onLevelTick() {}, onError(error) { throw new Error(error); }, onComplete() { completed = true; } });
		expect(running.size).toBe(1);
		recorder!.stop();
		expect(completed).toBe(true);
		expect(track.stopped).toBe(true);
		expect(running.size).toBe(0);
	} finally {
		Object.defineProperty(globalThis, 'navigator', { configurable: true, value: kept.navigator });
		(globalThis as any).window = kept.window;
		(globalThis as any).MediaRecorder = kept.MediaRecorder;
		globalThis.clearInterval = realClear;
	}
});
