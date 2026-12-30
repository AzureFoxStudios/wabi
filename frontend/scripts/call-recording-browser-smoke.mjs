// Records a call that goes over the server and looks at the file: are both voices, both cameras and the
// shared screen in it, and do sound and picture belong together.
// Ann is red and hums at 500 Hz, Bob is green and hums at 900 Hz, the shared screen is blue. Every two
// seconds Bob turns white and beeps at 2000 Hz at the same moment.
//   node scripts/call-recording-browser-smoke.mjs
// WABI_RECORDING_SECONDS: how long (default 12). WABI_RECORDING_OUT: put a few small pictures of the files there.
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { chromium } from 'playwright';
import { callWalk, startCallLab, until } from './call-lab.mjs';
import { colours, frame, share, starts, streams, tones } from './recording-file.mjs';

const seconds = Number(process.env.WABI_RECORDING_SECONDS || 12);
const mode = process.env.WABI_CALL_TEST_TRANSPORT || 'wabidb';
const out = await mkdtemp(join(tmpdir(), 'wabi-recording-')), pictures = process.env.WABI_RECORDING_OUT;
if (pictures) await mkdir(pictures, { recursive: true });
const RED = [220, 30, 30], GREEN = [30, 180, 60], BLUE = [30, 60, 220], WHITE = [255, 255, 255];
const ANN = 500, BOB = 900, BEEP = 2000;

/** A camera, a microphone and a screen that can be told apart in the file. */
const disguise = (one, look) => one.page.evaluate(({ colour, hertz, beep, screen }) => {
	const paint = (rgb, blink) => {
		const canvas = Object.assign(document.createElement('canvas'), { width: 640, height: 360 }), pen = canvas.getContext('2d');
		let n = 0;
		setInterval(() => {
			pen.fillStyle = `rgb(${blink && Date.now() % 2000 < 300 ? '255,255,255' : rgb})`; pen.fillRect(0, 0, 640, 360);
			pen.fillStyle = 'black'; pen.fillRect((n += 6) % 640, 170, 12, 12);
		}, 33);
		return canvas.captureStream(30).getVideoTracks()[0];
	};
	const context = new AudioContext();
	const hum = () => {
		const to = context.createMediaStreamDestination(), voice = context.createOscillator(), level = context.createGain();
		voice.frequency.value = hertz; level.gain.value = 0.15; voice.connect(level).connect(to); voice.start();
		if (beep) {
			const tone = context.createOscillator(), on = context.createGain();
			tone.frequency.value = beep; on.gain.value = 0; tone.connect(on).connect(to); tone.start();
			setInterval(() => { on.gain.value = Date.now() % 2000 < 300 ? 0.3 : 0; }, 5);
		}
		return to.stream.getAudioTracks()[0];
	};
	navigator.mediaDevices.getUserMedia = async (wanted) => new MediaStream([...(wanted.audio ? [hum()] : []), ...(wanted.video ? [paint(colour, beep)] : [])]);
	navigator.mediaDevices.getDisplayMedia = async () => new MediaStream([paint(screen)]);
}, look);

const recorder = (one, action, ...args) => one.page.evaluate(async ({ action, args }) => (await import('/src/lib/callRecording.ts'))[action](...args), { action, args });

/** Who this person's app names as recording the direct call. */
const signs = (one) => one.page.evaluate(async () => { let list; (await import('/src/lib/callRecordingPresence.ts')).directCallRecordingParticipants.subscribe((next) => { list = next; })(); return list.map((entry) => entry.username); });

async function record(one, other, name, options) {
	await recorder(one, 'startCallRecording', options);
	assert.deepEqual(await signs(other), [one.name], `${other.name} sees who records`);
	await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
	assert.deepEqual(await signs(other), [one.name], `${other.name} still sees who records`);
	const download = one.page.waitForEvent('download', { timeout: 60_000 });
	const [file] = await Promise.all([download, recorder(one, 'stopCallRecording')]);
	const path = join(out, `${name}-${file.suggestedFilename()}`);
	await file.saveAs(path);
	await until(`${other.name} sees that the recording is over`, async () => !(await signs(other)).length);
	return path;
}

const lab = await startCallLab(chromium, { mode });
const { step, person, state, end } = callWalk(lab, mode);
try {
	const ann = await person('rec_ann'), bob = await person('rec_bob');
	await disguise(ann, { colour: RED.join(), hertz: ANN, screen: BLUE.join() });
	await disguise(bob, { colour: GREEN.join(), hertz: BOB, beep: BEEP, screen: BLUE.join() });

	const look = async (path, video) => {
		const about = { file: path.split('/').at(-1), bytes: (await stat(path)).size, ...await streams(path) };
		const sound = await tones(path, [ANN, BOB]);
		Object.assign(about, { sound: sound.seconds, ann: share(sound.rows, 0, 0.01), bob: share(sound.rows, 1, 0.01) });
		if (video) {
			const picture = await colours(path, [RED, GREEN, BLUE, WHITE]);
			Object.assign(about, { picture: picture.seconds, red: share(picture.rows, 0, 0.02), green: share(picture.rows.map(([red, green, blue, white]) => [red, green + white, blue]), 1, 0.02), blue: share(picture.rows, 2, 0.1) });
			const beeps = starts((await tones(path, [BEEP], 0.02)).rows, 0, 0.03, 0.02), flashes = starts((await colours(path, [WHITE], 50)).rows, 0, 0.02, 0.02);
			about.apart = flashes.map((at) => beeps.map((beep) => beep - at).sort((a, b) => Math.abs(a) - Math.abs(b))[0]).filter((gap) => gap !== undefined && Math.abs(gap) < 1).map((gap) => Number(gap.toFixed(2)));
			if (pictures) for (const at of [2, seconds - 2]) await frame(path, at, join(pictures, `${about.file}-${at}.jpg`)).catch(() => undefined);
		}
		console.log(JSON.stringify(about));
		return about;
	};

	const whole = (about, video) => {
		assert.ok(Math.abs(about.sound - seconds) < 2, `the sound is ${about.sound} s of ${seconds}`);
		assert.ok(about.ann > 0.9, 'the voice of the one who records'); assert.ok(about.bob > 0.9, 'the voice of the other one');
		if (!video) return;
		assert.ok(Math.abs(about.picture - seconds) < 2, `the picture is ${about.picture} s of ${seconds}`);
		assert.ok(about.red > 0.9, 'the camera of the one who records'); assert.ok(about.green > 0.9, 'the camera of the other one'); assert.ok(about.blue > 0.9, 'the shared screen');
		assert.ok(about.apart.length > 2 && about.apart.every((gap) => Math.abs(gap) < 0.3), `sound and picture belong together: ${about.apart}`);
	};

	await step('a call over the server, sound only', async () => {
		await ann.ring(bob); await bob.answer();
		for (const [one, why] of [[ann, 'ann'], [bob, 'bob']]) await state(one, { inCall: true, others: /./, connection: 'connected' }, why).catch(async () => console.log(why, await one.state()));
		await new Promise((resolve) => setTimeout(resolve, 3000));
		assert.equal((await ann.state()).route, 'wabidb');
		whole(await look(await record(ann, bob, 'sound', { mode: 'audio' }), false));
	}, { fresh: false });
	for (const [name, sharer] of [['the other one shares', bob], ['the one who records shares', ann]]) await step(`both cameras on and ${name} a screen`, async () => {
		if ((await ann.state()).videoOff !== false || name === 'the other one shares') { await ann.camera(); await bob.camera(); }
		await sharer.call('startScreenShare');
		await new Promise((resolve) => setTimeout(resolve, 5000));
		try { whole(await look(await record(ann, bob, sharer.name, {}), true), true); }
		finally { await sharer.call('stopScreenShare'); }
	}, { fresh: false });
} finally {
	await lab.stop();
	await rm(out, { recursive: true, force: true });
}
end();
