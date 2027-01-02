import { afterAll, afterEach, beforeEach, expect, test } from 'bun:test';
import { compressVideoFileForUpload, smallerVideoKeepsSound } from './videoCompressor';

/**
 * A made-up browser. One step is one second: the video plays one picture on, whoever asked to draw is called, but not
 * behind another tab, and the recorder writes down what stands on the canvas. The file it makes is the list of those pictures.
 */
const real = { window: globalThis.window, document: globalThis.document, MediaRecorder: globalThis.MediaRecorder, HTMLVideoElement: globalThis.HTMLVideoElement };
let video: MadeUpVideo, recorder: MadeUpRecorder;
let drawn: number[] = [], now = 0, asked = 0;
let drawers = new Map<number, () => void>();
let timers = new Map<number, { at: number; every?: number; run: () => void }>();
const later = (run: () => void, ms: number, every?: number) => {
	timers.set(timers.size + 1, { at: now + ms, every, run });
	return timers.size;
};

class MadeUpVideo extends EventTarget {
	duration = 6; videoWidth = 1280; videoHeight = 720; currentTime = 0; paused = true; ended = false;
	set src(_: string) { queueMicrotask(() => this.dispatchEvent(new Event('loadedmetadata'))); }
	async play() { this.paused = false; }
	pause() { this.paused = true; }
	removeAttribute() {}
	load() {}
	captureStream() { return { getAudioTracks: () => [sound], getTracks: () => [sound] }; }
}
const sound = { kind: 'audio', stop() {} };
let recorded: unknown[] = [];
class MadeUpRecorder extends EventTarget {
	static isTypeSupported = (type: string) => type.startsWith(MadeUpRecorder.writes);
	static writes = 'video/webm';
	mimeType = MadeUpRecorder.writes;
	state = 'inactive';
	pictures: number[] = [];
	constructor() { super(); recorder = this; }
	start() { this.state = 'recording'; }
	pause() { this.state = 'paused'; }
	resume() { this.state = 'recording'; }
	stop() {
		this.state = 'inactive';
		this.dispatchEvent(Object.assign(new Event('dataavailable'), { data: new Blob([JSON.stringify(this.pictures)]) }));
		this.dispatchEvent(new Event('stop'));
	}
}

async function seconds(count: number): Promise<void> {
	for (; count > 0; count--) {
		await new Promise((resolve) => setImmediate(resolve));
		now += 1000;
		for (const [id, timer] of timers) if (now >= timer.at) {
			if (timer.every) timer.at += timer.every; else timers.delete(id);
			timer.run();
		}
		if (!video.paused && !video.ended) video.currentTime += 1;
		if (!document.hidden) for (const [id, draw] of [...drawers]) { drawers.delete(id); draw(); }
		if (recorder.state === 'recording') recorder.pictures.push(drawn.at(-1)!);
		if (video.currentTime >= video.duration && !video.ended) { video.ended = true; video.dispatchEvent(new Event('ended')); }
	}
}
function looksAway(hidden: boolean): void {
	(document as { hidden: boolean }).hidden = hidden;
	document.dispatchEvent(new Event('visibilitychange'));
}
const smaller = () => compressVideoFileForUpload(new File(['x'.repeat(5000)], 'holiday.mov', { type: 'video/quicktime' }), { preset: 'balanced_720p', timeoutMs: 60_000 });

beforeEach(() => {
	recorded = []; drawn = []; now = asked = 0; drawers = new Map(); timers = new Map(); MadeUpRecorder.writes = 'video/webm';
	const canvas = {
		getContext: () => ({ drawImage: (from: MadeUpVideo) => { drawn.push(from.currentTime); } }),
		captureStream: () => ({ addTrack: (track: unknown) => recorded.push(track), getTracks: () => [] })
	};
	Object.assign(globalThis, {
		MediaRecorder: MadeUpRecorder,
		HTMLVideoElement: MadeUpVideo,
		document: Object.assign(new EventTarget(), { hidden: false, createElement: (name: string) => name === 'video' ? (video = new MadeUpVideo()) : canvas }),
		window: {
			MediaRecorder: MadeUpRecorder,
			setTimeout: (run: () => void, ms: number) => later(run, ms),
			setInterval: (run: () => void, ms: number) => later(run, ms, ms),
			clearTimeout: (id: number) => timers.delete(id),
			clearInterval: (id: number) => timers.delete(id),
			requestAnimationFrame: (draw: () => void) => { drawers.set(++asked, draw); return asked; },
			cancelAnimationFrame: (id: number) => drawers.delete(id)
		}
	});
});
const { navigator } = globalThis;
const browserIs = (value: unknown) => Object.defineProperty(globalThis, 'navigator', { configurable: true, value });
afterEach(() => { browserIs(navigator); });
afterAll(() => { Object.assign(globalThis, real); });

test.each([['a moment', 4], ['longer than the time limit', 90]])('a video made smaller has every picture once, also when somebody looks at another tab for %s', async (_, away) => {
	const file = smaller();
	await seconds(3);
	looksAway(true);
	await seconds(away);
	looksAway(false);
	await seconds(6);
	expect(JSON.parse(await (await file).text())).toEqual([1, 2, 3, 4, 5, 6]);
	expect(drawn).toEqual([0, 1, 2, 3, 3, 4, 5, 6]); // once each, and the one where it stopped again
});

test('a browser that records mp4 makes a file that opens as one', async () => {
	MadeUpRecorder.writes = 'video/mp4';
	const file = smaller();
	await seconds(8);
	const { name, type } = await file;
	expect([name, type]).toEqual(['holiday-compressed.mp4', 'video/mp4']);
});

test('a video made smaller keeps its sound', async () => {
	const file = smaller();
	await seconds(8);
	await file;
	expect(recorded).toEqual([sound]);
});

test('where the sound would be lost, no video is made smaller', async () => {
	browserIs({ userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/60.5 Safari/605.1.15' });
	expect(smallerVideoKeepsSound()).toBe(false); // the Linux app, also with an engine that hands over the sound
	browserIs(navigator);
	expect(smallerVideoKeepsSound()).toBe(true);
	Object.assign(globalThis, { HTMLVideoElement: class {} }); // an engine that doesn't
	expect(smallerVideoKeepsSound()).toBe(false);
	const file = smaller().then(() => 'made smaller', (error) => error.code);
	await seconds(8);
	expect(await file).toBe('unsupported_runtime');
});
