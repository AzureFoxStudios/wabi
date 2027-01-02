// Records a call that goes over the server and looks at the file: are both voices, both cameras and the
// shared screen in it, and do sound and picture belong together.
// Ann is red and hums at 500 Hz, Bob is green and hums at 900 Hz, the shared screen is blue. Every two
// seconds Bob turns white and beeps at 2000 Hz at the same moment, and in between Ann turns yellow and beeps
// at 3000 Hz: her voice and camera reach the file without a line in between, his the way the call plays them. Then what can go wrong around it: a
// dropped line, a hang-up by the other side, a page that dies.
//   node scripts/call-recording-browser-smoke.mjs
// WABI_RECORDING_SECONDS: how long (default 12). WABI_RECORDING_LONG=1: only the long one with everything in it. WABI_RECORDING_OUT: put a few small pictures of the files there.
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
const RED = [220, 30, 30], GREEN = [30, 180, 60], BLUE = [30, 60, 220], WHITE = [255, 255, 255], YELLOW = [255, 230, 0];
const ANN = 500, BOB = 900, BEEP = 2000, OWN_BEEP = 3000;

/** A camera, a microphone and a screen that can be told apart in the file. */
const disguise = (one, look) => one.page.evaluate(({ colour, hertz, beep, flash, at, screen }) => {
	const now = () => (Date.now() + at) % 2000 < 300;
	const paint = (rgb, blink) => {
		const canvas = Object.assign(document.createElement('canvas'), { width: 640, height: 360 }), pen = canvas.getContext('2d');
		let n = 0;
		setInterval(() => {
			pen.fillStyle = `rgb(${blink && now() ? flash : rgb})`; pen.fillRect(0, 0, 640, 360);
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
			setInterval(() => { on.gain.value = now() ? 0.3 : 0; }, 5);
		}
		return to.stream.getAudioTracks()[0];
	};
	navigator.mediaDevices.getUserMedia = async (wanted) => new MediaStream([...(wanted.audio ? [hum()] : []), ...(wanted.video ? [paint(colour, beep)] : [])]);
	navigator.mediaDevices.getDisplayMedia = async () => new MediaStream([paint(screen)]);
}, look);

const recorder = (one, action, ...args) => one.page.evaluate(async ({ action, args }) => (await import('/src/lib/callRecording.ts'))[action](...args), { action, args });
const recording = (one) => one.page.evaluate(async () => { let state; (await import('/src/lib/callRecording.ts')).callRecordingState.subscribe((next) => { state = next; })(); return state; });

/** Who this person's app names as recording a call they are in. */
const signs = (one) => one.page.evaluate(async () => {
	const p = await import('/src/lib/callRecordingPresence.ts'), read = (store) => { let value; store.subscribe((next) => { value = next; })(); return value; };
	return [read(p.directCallRecordingParticipants), ...Object.values(read(p.groupCallRecordingParticipants)), ...Object.values(read(p.voiceCallRecordingParticipants))].flat().map((entry) => entry.username);
});
const signGone = (one) => until(`${one.name} sees that nobody records any more`, async () => !(await signs(one)).length);
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The card after a recording. */
const card = (one) => one.page.locator('[data-recording-card]');

/** Lets it record, stops as `stop` does, and takes the file the browser is given. */
async function untilSaved(one, other, name, stop, last = seconds, call = `with ${other.name}`) {
	await until(`${one.name} records`, async () => (await recording(one)).status === 'recording');
	assert.deepEqual(await signs(other), [one.name], `${other.name} sees who records`);
	await pause(last * 1000);
	const download = one.page.waitForEvent('download', { timeout: 60_000 });
	const [file] = await Promise.all([download, stop()]);
	const path = join(out, `${name} ${file.suggestedFilename()}`);
	await file.saveAs(path);
	await signGone(other);
	assert.match(file.suggestedFilename(), new RegExp(`^Wabi call ${call}, \\d{4}-\\d\\d-\\d\\d \\d\\d\\.\\d\\d\\.(mp4|m4a|webm)$`));
	await card(one).getByText('Recording saved').waitFor();
	return path;
}

/** Records the way a person does it: the button in the call, and the same button again. */
async function record(one, other, name, row, during = async () => {}) {
	// A call without pictures sits in the bar at the bottom, and Record is there too.
	const key = one.page.locator('.call-dock, .docked-bar').getByRole('button', { name: 'Record', exact: true });
	try { await key.click(); }
	catch (error) { if (pictures) await one.page.screenshot({ path: join(pictures, `no-button-${name}.jpg`), type: 'jpeg', quality: 45 }); throw error; }
	if (pictures) await one.page.screenshot({ path: join(pictures, `menu-${name}.jpg`), type: 'jpeg', quality: 45 });
	await one.page.getByRole('menuitem', { name: row }).click();
	return untilSaved(one, other, name, async () => { await during(); assert.deepEqual(await signs(other), [one.name], `${other.name} still sees who records`); await key.click(); });
}

const lab = await startCallLab(chromium, { mode });
const { step, person, state, reconnects, end } = callWalk(lab, mode);
try {
	const ann = await person('rec_ann'), bob = await person('rec_bob');
	await disguise(ann, { colour: RED.join(), hertz: ANN, beep: OWN_BEEP, flash: YELLOW.join(), at: 1000, screen: BLUE.join() });
	await disguise(bob, { colour: GREEN.join(), hertz: BOB, beep: BEEP, flash: WHITE.join(), at: 0, screen: BLUE.join() });

	const look = async (path, video) => {
		const about = { file: path.split('/').at(-1), bytes: (await stat(path)).size, ...await streams(path) };
		const sound = await tones(path, [ANN, BOB]);
		Object.assign(about, { sound: sound.seconds, ann: share(sound.rows, 0, 0.01), bob: share(sound.rows, 1, 0.01) });
		if (video) {
			const picture = await colours(path, [RED, GREEN, BLUE, WHITE, YELLOW]);
			Object.assign(about, { picture: picture.seconds, red: share(picture.rows.map(([red, , , , yellow]) => [red + yellow]), 0, 0.02), green: share(picture.rows.map(([, green, , white]) => [green + white]), 0, 0.02), blue: share(picture.rows, 2, 0.1) });
			const apart = async (beep, flash) => {
				// Of a long one the last two minutes: by then the two would have come apart.
				const from = Math.max(0, seconds - 120);
				const beeps = starts((await tones(path, [beep], 0.02, from)).rows, 0, 0.03, 0.02), flashes = starts((await colours(path, [flash], 50, from)).rows, 0, 0.02, 0.02);
				return flashes.map((at) => beeps.map((beep) => beep - at).sort((a, b) => Math.abs(a) - Math.abs(b))[0]).filter((gap) => gap !== undefined && Math.abs(gap) < 1).map((gap) => Number(gap.toFixed(2)));
			};
			Object.assign(about, { own: await apart(OWN_BEEP, YELLOW), others: await apart(BEEP, WHITE) });
			if (pictures) for (const at of [2, seconds - 2]) await frame(path, at, join(pictures, `${about.file}-${at}.jpg`)).catch(() => undefined);
		}
		console.log(JSON.stringify(about));
		return about;
	};

	const whole = (about, video) => {
		assert.ok(Math.abs(about.sound - seconds) < 2 + seconds / 500, `the sound is ${about.sound} s of ${seconds}`);
		assert.ok(about.ann > 0.9, 'the voice of the one who records'); assert.ok(about.bob > 0.9, 'the voice of the other one');
		if (!video) return;
		assert.ok(Math.abs(about.picture - seconds) < 2 + seconds / 500, `the picture is ${about.picture} s of ${seconds}`);
		assert.ok(about.red > 0.9, 'the camera of the one who records'); assert.ok(about.green > 0.9, 'the camera of the other one'); assert.ok(about.blue > 0.9, 'the shared screen');
		// How late the voice of the other one is against his picture is up to the call: it keeps more of the voice in
		// hand on a rough line. The page that beeps and flashes can stumble too, so a single stray one says nothing.
		for (const [gaps, most] of [[about.own, 0.2], [about.others, 0.5]]) {
			const near = gaps.filter((gap) => Math.abs(gap) < most), late = (half) => half.reduce((sum, gap) => sum + gap, 0) / half.length, middle = Math.ceil(near.length / 2);
			assert.ok(near.length > 2 && near.length >= gaps.length * 0.6, `sound and picture belong together: ${gaps}`);
			if (gaps === about.own) assert.ok(Math.abs(late(near.slice(middle)) - late(near.slice(0, middle))) < 0.1, `and stay together: ${gaps}`);
		}
	};

	const start = async () => {
		await ann.ring(bob); await bob.answer();
		for (const one of [ann, bob]) await state(one, { inCall: true, connection: 'connected', ...(mode === 'wabidb' ? { route: 'wabidb' } : {}) }, 'at the start');
		await pause(3000);
	};
	const shares = async (sharer) => { await sharer.call('startScreenShare'); await pause(5000); };

	const long = Boolean(process.env.WABI_RECORDING_LONG);
	if (long) await step(`${seconds} seconds with both cameras and a shared screen`, async () => {
		await start();
		for (const one of [ann, bob]) await one.camera();
		await shares(bob);
		const heap = () => ann.page.evaluate(async () => { globalThis.gc?.(); return Math.round(performance.memory.usedJSHeapSize / 2 ** 20); }).catch(() => null);
		const heaps = [], every = setInterval(async () => { const mb = await heap(), now = await recording(ann).catch(() => null); heaps.push(mb); console.log(`${Math.round((now?.elapsedMs ?? 0) / 1000)} s, ${now?.status}, page ${mb} MB`); }, 300_000);
		try { whole(await look(await record(ann, bob, 'long', 'Record with pictures'), true), true); } finally { clearInterval(every); }
		assert.ok(heaps.length < 3 || heaps.at(-1) < heaps[1] + 100, `the page grew: ${heaps} MB`);
	});
	else {
	await step('a call over the server, sound only', async () => {
		await start();
		whole(await look(await record(ann, bob, 'sound', 'Record sound only'), false));
		assert.equal(await card(ann).locator('[data-recording-send]').count(), 0, 'no recordings room here, so nothing offers it');
		await card(ann).getByRole('button', { name: 'Close' }).click();
	}, { fresh: false });

	for (const [name, sharer] of [['the other one shares', bob], ['the one who records shares', ann]]) await step(`both cameras on and ${name} a screen`, async () => {
		for (const one of [ann, bob]) if ((await one.state()).videoOff !== false || mode === 'wabidb' && !(await one.page.evaluate(async () => { let size; (await import('/src/lib/callingVideoState.ts')).selectedLocalVideo.subscribe((all) => { size = all.has('camera'); })(); return size; }))) await one.camera();
		await shares(sharer);
		try {
			whole(await look(await record(ann, bob, sharer.name, 'Record with pictures', async () => {
				if (pictures) for (const one of [ann, bob]) await one.page.screenshot({ path: join(pictures, `window-${one.name}-${sharer.name}.jpg`), type: 'jpeg', quality: 45 });
			}), true), true);
			if (pictures) await ann.page.screenshot({ path: join(pictures, `after-${sharer.name}.jpg`), type: 'jpeg', quality: 45 });
		} finally { await sharer.call('stopScreenShare'); }
	}, { fresh: false });

	if (mode === 'wabidb') await step('a picture that a weak line holds up is not in the file as if it moved', async () => {
		const hold = (trouble) => ann.page.evaluate(async (trouble) => {
			const { tellTrouble } = await import('/src/lib/pictureTrouble.ts');
			let session; (await import('/src/lib/callingVideoState.ts')).mediaViewSessionId.subscribe((id) => { session = id; })();
			let key; (await import('/src/lib/callingVideoState.ts')).selectedRemoteVideo.subscribe((all) => { key = [...all.keys()].find((one) => one.endsWith(':camera')); })();
			if (!key) throw new Error('no camera comes over the server');
			window.__held ??= { viewSessionId: session };
			tellTrouble(window.__held, key, trouble);
		}, trouble);
		try {
			const path = await record(ann, bob, 'held up', 'Record with pictures', async () => {
				await hold('off'); await pause(5000); await hold(null); await pause(5000);
			});
			const green = (await colours(path, [GREEN, WHITE], 1)).rows.map(([green, white]) => green + white > 0.02);
			console.log(JSON.stringify({ green }));
			if (pictures) await frame(path, seconds + 3, join(pictures, 'held-up.jpg'));
			assert.ok(green.slice(2, seconds - 1).every(Boolean), `his camera before: ${green}`);
			assert.ok(green.slice(seconds + 2, seconds + 4).every((one) => !one), `while it is held up: ${green}`);
			assert.ok(green.slice(-3, -1).every(Boolean), `and afterwards: ${green}`);
		} finally { await hold(null); }
	}, { fresh: false });

	await step('turned down and deafened, the other voice is in the file all the same', async () => {
		await ann.press('toggleDeafen');
		try {
			const about = await look(await record(ann, bob, 'deaf', 'Record sound only'), false);
			assert.ok(about.bob > 0.9, `the voice of the other one: ${about.bob}`);
		} finally {
			await ann.press('toggleDeafen');
			// Hearing again leaves the microphone off.
			if ((await ann.state()).muted) await ann.press('toggleMute');
		}
	}, { fresh: false });

	await step('somebody who looks at something else sees the sign too', async () => {
		await recorder(ann, 'startCallRecording', { mode: 'audio' });
		await untilSaved(ann, bob, 'elsewhere', async () => {
			await bob.page.getByRole('button', { name: 'Minimize call' }).click();
			await bob.page.locator('[data-recording-sign]').getByText(`${ann.name} is recording this call`).waitFor();
			if (pictures) {
				await bob.page.screenshot({ path: join(pictures, 'sign-elsewhere.jpg'), type: 'jpeg', quality: 45 });
				await bob.page.setViewportSize({ width: 390, height: 800 }); await pause(1500);
				await bob.page.screenshot({ path: join(pictures, 'sign-phone.jpg'), type: 'jpeg', quality: 45 });
				await bob.page.setViewportSize({ width: 1280, height: 800 });
			}
			await recorder(ann, 'stopCallRecording');
		}, 1);
		await until('the sign is gone', async () => (await bob.page.locator('[data-recording-sign]').count()) === 0);
	}, { fresh: false });

	await step('a recording goes into the recordings room only on a press, and only into the one that was shown', async () => {
		// This server has no Lore, so its answers are made here.
		const sent = [];
		let room = { channelId: 'ch_1', name: 'Recordings', minRole: null, roles: ['Artist'], asSeen: 'first' };
		await ann.page.route('**/api/addons/lore/recordings*', (route) => {
			if (route.request().method() === 'GET') return route.fulfill({ json: room });
			const seen = new URL(route.request().url()).searchParams.get('asSeen');
			sent.push(seen);
			return route.fulfill(seen === room.asSeen ? { json: {} } : { status: 409, json: {} });
		});
		try {
			await recorder(ann, 'startCallRecording', { mode: 'audio' });
			await untilSaved(ann, bob, 'room', () => recorder(ann, 'stopCallRecording'), 2);
			const send = card(ann).locator('[data-recording-send]');
			await send.waitFor();
			await card(ann).getByText('only with the role Artist').waitFor();
			await pause(3000);
			assert.deepEqual(sent, [], 'nothing is sent by itself');
			if (pictures) await ann.page.screenshot({ path: join(pictures, 'card.jpg'), type: 'jpeg', quality: 45 });
			room = { ...room, roles: [], asSeen: 'second' };
			await send.click();
			await card(ann).getByText('Nothing was sent').waitFor();
			await card(ann).getByText('All signed-in accounts').waitFor();
			await send.click();
			await card(ann).getByText('It is in Recordings now').waitFor();
			assert.deepEqual(sent, ['first', 'second']);
		} finally { await ann.page.unroute('**/api/addons/lore/recordings*'); }
	}, { fresh: false });

	await step('Stop right after Record: nothing is recorded and no sign stays', async () => {
		await ann.page.evaluate(async () => { const { startCallRecording, stopCallRecording } = await import('/src/lib/callRecording.ts'); const started = startCallRecording({ mode: 'audio' }); await stopCallRecording(); await started; });
		await pause(1500);
		assert.deepEqual(await signs(bob), []); assert.equal((await recording(ann)).status, 'idle');
	}, { fresh: false });

	await step('Stop, and Record again at once: the other side sees who records until the second one is over', async () => {
		await recorder(ann, 'startCallRecording', { mode: 'audio' });
		await until(`${ann.name} records`, async () => (await recording(ann)).status === 'recording');
		await pause(1000);
		await ann.page.evaluate(async () => { const { startCallRecording, stopCallRecording } = await import('/src/lib/callRecording.ts'); await stopCallRecording(); await startCallRecording({ mode: 'audio' }); });
		await pause(2000);
		assert.deepEqual(await signs(bob), [ann.name]);
		await recorder(ann, 'stopCallRecording');
		await signGone(bob);
	}, { fresh: false });

	await step('a browser that cannot record says so before, not after', async () => {
		// The engine of the Linux app has a recorder, but nothing comes out of it.
		const asked = (engine) => ann.page.evaluate(async (engine) => {
			if (engine) Object.defineProperty(navigator, 'userAgent', { value: engine, configurable: true }); else delete navigator.userAgent;
			(await import('/src/lib/presenceIdentity.ts')).currentUser.update((me) => ({ ...me }));
		}, engine);
		await asked('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15');
		try {
			await ann.page.locator('.call-dock, .docked-bar').getByRole('button', { name: 'Record', exact: true }).click();
			const row = ann.page.getByRole('menuitem', { name: 'Record with pictures' });
			await row.getByText("This browser can't record").waitFor();
			assert.ok(await row.isDisabled() || await row.getAttribute('aria-disabled') === 'true');
			await ann.page.keyboard.press('Escape');
			// A note stays as long as the mouse is on it, and the next one waits.
			await ann.page.mouse.move(5, 300);
			await recorder(ann, 'pressRecord', 'audio');
			await ann.page.getByRole('status').getByText("This browser can't record").waitFor();
			assert.equal((await recording(ann)).status, 'idle');
			assert.deepEqual(await signs(bob), []);
		} finally { await asked(null); }
	}, { fresh: false });

	await step('a recorder that gives nothing: no empty file, and it says so', async () => {
		let downloads = 0;
		const count = () => { downloads++; };
		ann.page.on('download', count);
		await ann.page.evaluate(() => {
			const real = window.MediaRecorder;
			window.MediaRecorder = class extends real { set ondataavailable(tell) { super.ondataavailable = () => tell({ data: new Blob([]) }); } };
			window.__recorder = () => { window.MediaRecorder = real; };
		});
		try {
			await recorder(ann, 'pressRecord', 'audio');
			await pause(2500);
			await recorder(ann, 'pressRecord');
			await ann.page.getByText('Nothing was recorded').waitFor();
			await pause(1500);
			assert.equal(downloads, 0); assert.equal((await recording(ann)).status, 'idle');
			assert.deepEqual(await signs(bob), []);
		} finally { ann.page.off('download', count); await ann.page.evaluate(() => window.__recorder()); }
	}, { fresh: false });

	await step('only the single voices have something in them: they are saved, and it says so', async () => {
		await ann.page.evaluate(() => {
			const real = window.MediaRecorder;
			let first = true;
			window.MediaRecorder = class extends real {
				empty = first;
				constructor(...how) { super(...how); first = false; }
				set ondataavailable(tell) { super.ondataavailable = this.empty ? () => tell({ data: new Blob([]) }) : tell; }
			};
			window.__recorder = () => { window.MediaRecorder = real; };
		});
		try {
			await recorder(ann, 'startCallRecording', { mode: 'audio', stemMode: 'mixed-plus-mic' });
			await pause(2500);
			const download = ann.page.waitForEvent('download', { timeout: 60_000 });
			await recorder(ann, 'stopCallRecording');
			await download;
			await card(ann).getByText('All there is are the single voices').waitFor();
			if (pictures) await ann.page.screenshot({ path: join(pictures, 'only-voices.jpg'), type: 'jpeg', quality: 45 });
			await card(ann).getByRole('button', { name: 'Close' }).click();
		} finally { await ann.page.evaluate(() => window.__recorder()); }
	}, { fresh: false });

	await step('the server does not confirm the sign: nothing is recorded, and it says so', async () => {
		await ann.page.evaluate(async () => { const socket = (await import('/src/lib/socketConnection.ts')).getSocket(), emit = socket.emit; socket.emit = function (event, ...rest) { if (event !== 'call-recording-set-active') return emit.call(this, event, ...rest); rest.at(-1)({ ok: false, error: 'no' }); return this; }; window.__emit = () => { delete socket.emit; }; });
		try {
			await recorder(ann, 'pressRecord', 'audio');
			assert.equal((await recording(ann)).status, 'idle');
			await ann.page.getByText("the server didn't confirm that the others can see it").waitFor();
		} finally { await ann.page.evaluate(() => window.__emit()); }
	}, { fresh: false });

	await step('the one who was called records', async () => {
		whole(await look(await record(bob, ann, 'called', 'Record sound only'), false));
	}, { fresh: false });

	await step('the line of the one who records drops, which ends a direct call for the other one: it is saved', async () => {
		await recorder(ann, 'startCallRecording', { mode: 'audio' });
		// On a long line the new connection can be there before the server notices the end of the old one. Then the call goes on.
		let goesOn = false;
		const about = await look(await untilSaved(ann, bob, 'drop', async () => {
			await reconnects(ann);
			await pause(8000);
			goesOn = (await bob.state()).inCall && (await recording(ann)).status === 'recording';
			if (!goesOn) return;
			console.log('        the call outlived the drop');
			assert.deepEqual(await signs(bob), [ann.name], 'and the sign with it');
			await recorder(ann, 'stopCallRecording');
		}, 6), false);
		assert.ok(about.sound > 5 && about.sound < 30, `${about.sound} s`);
		if (goesOn) return;
		await card(ann).getByText('It ended early').waitFor();
		await state(bob, { inCall: false }, 'the server has ended the call for him');
	});

	await step('the same in a group call, which goes on: the recording goes on too', async () => {
		for (const one of [ann, bob]) if ((await one.state()).inCall) await one.hangUp();
		await lab.ended(ann, bob);
		const { channelId } = await ann.request('create-group', { groupName: 'Band', userIds: [bob.stable] }, 'group-operation-result');
		await until('both have the group', async () => (await Promise.all([ann, bob].map((one) => one.page.evaluate(async (id) => { let list; (await import('/src/lib/channelStore.ts')).channels.subscribe((next) => { list = next; })(); return list.some((channel) => channel.id === id); }, channelId)))).every(Boolean));
		await ann.call('startGroupCall', channelId, 'Band', false, { invitees: [{ stableUserId: bob.stable, username: bob.name }] });
		await bob.answer();
		for (const one of [ann, bob]) await state(one, { inCall: true, mode: 'group' }, 'in the group call');
		await pause(3000);
		await recorder(ann, 'startCallRecording', { mode: 'audio' });
		const path = await untilSaved(ann, bob, 'group-drop', async () => {
			// Every change of it, however short.
			await bob.page.evaluate(async () => { const { groupCallRecordingParticipants } = await import('/src/lib/callRecordingPresence.ts'); window.__named = []; groupCallRecordingParticipants.subscribe((all) => window.__named.push(Object.values(all).flat().length)); });
			await reconnects(ann);
			for (let n = 0; n < 8; n++) {
				await pause(1000);
				const now = await recording(ann);
				assert.ok(now.status === 'recording' && !now.paused, `after ${n + 1} s: ${JSON.stringify(now)}`);
				assert.deepEqual(await signs(bob), [ann.name], 'the sign stays the whole time');
			}
			assert.ok(!(await bob.page.evaluate(() => window.__named)).includes(0), 'also while the line was away');
			await recorder(ann, 'stopCallRecording');
		}, 4, 'in Band');
		const about = await look(path, false);
		assert.ok(about.sound > 11 && about.ann > 0.9, 'the own voice goes on through the drop');
		assert.ok(about.bob > 0.5, 'the other voice comes back');
		for (const one of [ann, bob]) await one.hangUp();
		await lab.ended(ann, bob);
	});

	// Voice rooms never go directly from one to the other.
	if (mode !== 'p2p-only') await step('in a voice room', async () => {
		const room = await ann.page.evaluate(async () => { let list; (await import('/src/lib/channelStore.ts')).channels.subscribe((next) => { list = next; })(); return list.find((channel) => channel.type === 'voice'); });
		for (const one of [ann, bob]) await one.call('joinVoiceChannel', room.id);
		for (const one of [ann, bob]) await state(one, { inCall: true, mode: 'channel' }, 'in the voice room');
		await pause(3000);
		await recorder(ann, 'startCallRecording', { mode: 'audio' });
		const about = await look(await untilSaved(ann, bob, 'room', () => recorder(ann, 'stopCallRecording'), 6, `in ${room.name}`), false);
		assert.ok(about.sound > 5 && about.ann > 0.9 && about.bob > 0.9, 'both voices');
		for (const one of [ann, bob]) await one.call('leaveVoiceChannel', room.id);
		await lab.ended(ann, bob);
	});

	await step('the other one hangs up: what was recorded is saved', async () => {
		if (!(await ann.state()).inCall) await start();
		await recorder(ann, 'startCallRecording', { mode: 'audio' });
		const about = await look(await untilSaved(ann, bob, 'hang-up', () => bob.hangUp(), 6), false);
		assert.ok(about.sound > 4, `${about.sound} s of 6`);
		await card(ann).getByText('The call ended').waitFor();
	});

	await step('the page dies in the middle: the next one offers what there was', async () => {
		await start();
		await recorder(ann, 'startCallRecording', { mode: 'audio' });
		await pause(6000);
		// Gone without a word, as in a crash. A page that is closed says goodbye first, and that is not tested here.
		// Neither the command nor closing such a page ever answers.
		const old = ann.page, crash = await ann.context.newCDPSession(old), gone = old.waitForEvent('crash');
		void crash.send('Page.crash').catch(() => undefined);
		await gone;
		const page = await ann.context.newPage();
		await page.goto(old.url());
		await page.locator('[data-recording-card]').getByText('A recording was cut off').waitFor({ timeout: 60_000 });
		const [file] = await Promise.all([page.waitForEvent('download'), page.locator('[data-recording-card]').getByRole('button', { name: 'Save', exact: true }).click()]);
		const path = join(out, file.suggestedFilename());
		await file.saveAs(path);
		const about = await look(path, false);
		assert.ok(about.sound > 4 && about.ann >= 0.8 && about.bob >= 0.8, 'both voices until the end');
	}, { fresh: false });
	}
} finally {
	await lab.stop();
	await rm(out, { recursive: true, force: true });
}
end();
