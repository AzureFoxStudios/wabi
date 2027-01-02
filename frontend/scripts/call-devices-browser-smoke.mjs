// The devices of a call: another microphone and another speaker from the list in the call, the sound of a shared
// screen, a microphone that is unplugged, and a phone that turns its camera around.
// Real browser pages with Chromium's made-up microphones and speakers, and an empty server of its own.
//   node scripts/call-devices-browser-smoke.mjs
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { callWalk, startCallLab, until } from './call-lab.mjs';

const lab = await startCallLab(chromium, { mode: 'auto' });
const { step, person, end } = callWalk(lab, 'auto');

/** Picks a row in the call's list, More › "Camera and sound…". Returns the device, once the list shows it as the one in use. */
async function pick({ page }, group, wanted) {
	await page.locator('.call-dock, .docked-bar').first().waitFor();
	const small = page.locator('.docked-bar'); // a call that is not open on the screen stands in a corner
	if (await small.isVisible()) await small.getByRole('button', { name: 'Open' }).click();
	await page.locator('.call-dock').getByRole('button', { name: 'More' }).click();
	await page.getByRole('menuitem', { name: 'Camera and sound…' }).click();
	const row = page.getByRole('group', { name: group, exact: true }).getByRole('button', { name: wanted });
	await row.click();
	await until(`"${wanted}" is marked in the list`, async () => (await row.getAttribute('aria-pressed')) === 'true');
	const name = (await row.textContent()).trim();
	await page.keyboard.press('Escape');
	return page.evaluate(async (name) => (await navigator.mediaDevices.enumerateDevices()).find(({ label }) => label === name)?.deviceId, name);
}
/** The microphone that is switched on. */
const microphone = ({ page }) => page.evaluate(async () => {
	const [track] = (await import('/src/lib/audioCapture.ts')).getActiveAudioCaptureSession()?.sourceStream.getAudioTracks() ?? [];
	return track?.readyState === 'live' ? track.getSettings().deviceId : null;
});
/** Where the page plays: every <audio> of the call, and the one audio graph for everything that comes through the server. */
const speakers = ({ page }) => page.evaluate(async () => ({
	voices: [...document.querySelectorAll('.remote-audio-sink audio')].map((audio) => audio.paused || audio.muted ? 'silent' : audio.sinkId),
	graph: (await import('/src/lib/callAudioGraph.ts')).ensureCallAudioGraph().ctx.sinkId
}));
/** Everything of the call plays there now. A graph that has just begun takes a moment to change over. */
const playsOn = (one, voices, graph) => until(`${one.name} hears everything from "${graph}"`, async () => {
	const now = await speakers(one);
	return JSON.stringify(now) === JSON.stringify({ voices, graph }) || now;
}, 10_000);
/** Shares a made-up screen that plays a tone. */
const showsWithSound = async (one) => {
	await one.page.evaluate(() => {
		navigator.mediaDevices.getDisplayMedia = async () => {
			const canvas = Object.assign(document.createElement('canvas'), { width: 640, height: 360 }), ink = canvas.getContext('2d');
			setInterval(() => { ink.fillStyle = `hsl(${performance.now() / 20} 80% 50%)`; ink.fillRect(0, 0, 640, 360); }, 100);
			const context = new AudioContext(), tone = context.createOscillator(), out = context.createMediaStreamDestination();
			tone.connect(out); tone.start();
			return new MediaStream([...canvas.captureStream(10).getTracks(), ...out.stream.getTracks()]);
		};
	});
	await one.call('startScreenShare');
};
/** How loud the shared screen of `other` is where it comes out: 0 when nothing plays it. */
const screenSound = ({ page }, other) => page.evaluate(async (id) => {
	const shares = (await import('/src/lib/calling.ts')).screenShares;
	let share; shares.subscribe((all) => { share = all.find(({ userId }) => userId === id); })();
	const [track] = share?.stream.getAudioTracks() ?? [];
	const player = [...document.querySelectorAll('audio, video')].find((one) => track && !one.paused && !one.muted && one.srcObject?.getAudioTracks().includes(track));
	if (!player) return 0;
	const context = new AudioContext(), ear = context.createAnalyser(), wave = new Float32Array(ear.fftSize);
	context.createMediaStreamSource(player.srcObject).connect(ear);
	await new Promise((resolve) => setTimeout(resolve, 400));
	ear.getFloatTimeDomainData(wave);
	await context.close();
	return Math.sqrt(wave.reduce((sum, value) => sum + value * value, 0) / wave.length);
}, other.stable);
/** The microphone in use goes away, as when its plug is pulled. `last`: and there is no other one. */
const unplug = ({ page }, { last = false } = {}) => page.evaluate(async (last) => {
	const [track] = (await import('/src/lib/audioCapture.ts')).getActiveAudioCaptureSession().sourceStream.getAudioTracks();
	if (last) navigator.mediaDevices.getUserMedia = async () => { throw new DOMException('Requested device not found', 'NotFoundError'); };
	track.stop();
	track.dispatchEvent(new Event('ended'));
}, last);
const plugIn = ({ page }) => page.evaluate(() => {
	delete navigator.mediaDevices.getUserMedia; // the browser's own again
	navigator.mediaDevices.dispatchEvent(new Event('devicechange'));
});
/** From now on this person has the cameras of a phone: only one of them opens at a time, and it takes a moment. The front one gives red pictures, the back one blue ones. */
const phoneCameras = ({ page }) => page.evaluate(() => {
	const media = navigator.mediaDevices, real = media.getUserMedia.bind(media), open = [];
	const opened = (track, side) => {
		const { clone } = track;
		open.push(track);
		return Object.assign(track, { getSettings: () => ({ deviceId: side, facingMode: side, width: 640, height: 360 }), clone: () => opened(clone.call(track), side) });
	};
	media.getUserMedia = async (wanted) => {
		if (!wanted.video) return real(wanted);
		if (open.some(({ readyState }) => readyState === 'live')) throw new DOMException('Could not start video source', 'NotReadableError');
		await new Promise((resolve) => setTimeout(resolve, 700));
		const side = wanted.video.facingMode?.exact ?? 'user', canvas = Object.assign(document.createElement('canvas'), { width: 640, height: 360 }), ink = canvas.getContext('2d');
		const paint = () => {
			ink.fillStyle = side === 'user' ? '#c00' : '#00c'; ink.fillRect(0, 0, 640, 360);
			ink.fillStyle = '#fff'; ink.fillRect((performance.now() / 5) % 600, 310, 40, 40);
		};
		paint(); setInterval(paint, 50);
		return new MediaStream([opened(canvas.captureStream(15).getVideoTracks()[0], side)]);
	};
});
/** Notes from now on which camera is on this person's call screen, one after the other. "none": there is no picture, "black": there is one, of nothing. */
const watchCamera = ({ page }) => page.evaluate(() => {
	const seen = window.__camera = [], ink = Object.assign(document.createElement('canvas'), { width: 1, height: 1 }).getContext('2d', { willReadFrequently: true });
	clearInterval(window.__watch);
	window.__watch = setInterval(() => {
		const video = [...document.querySelectorAll('.call-stage video')].find((one) => !one.hidden && one.videoWidth);
		if (video) ink.drawImage(video, video.videoWidth / 2, video.videoHeight / 2, 1, 1, 0, 0, 1, 1);
		const [red, , blue] = ink.getImageData(0, 0, 1, 1).data, now = !video ? 'none' : red + blue < 60 ? 'black' : red > blue ? 'front' : 'back';
		if (seen.at(-1) !== now) seen.push(now);
	}, 50);
});
const cameraOf = (one, wanted, why) => until(`${one.name} sees ${wanted}, ${why}`, async () => {
	const seen = await one.page.evaluate(() => window.__camera);
	return JSON.stringify(seen) === JSON.stringify(wanted) || seen;
}, 15_000);
const turnButton = ({ page }) => page.locator('.call-dock').getByRole('button', { name: 'Turn the camera around' });
/** The one with the phone turns the camera around and back, and `other` sees one after the other with no hole between them. */
async function turnsAround(phone, other) {
	for (const one of [phone, other]) await one.press('openChannelCallPanel');
	await phone.camera();
	await other.sees(phone, { camera: 'moving' }, 'before the phone turns its camera around');
	await watchCamera(other);
	const turn = turnButton(phone), own = phone.page.locator('.call-stage video').first();
	const mirrored = (wanted, why) => until(why, async () => (await own.evaluate((video) => getComputedStyle(video).transform.startsWith('matrix(-1'))) === wanted, 5_000);
	await mirrored(true, 'the own front camera is like a mirror');
	await turn.click();
	await cameraOf(other, ['front', 'back'], 'after the first press');
	await mirrored(false, 'what the back camera shows is not turned over');
	await turn.click();
	await cameraOf(other, ['front', 'back', 'front'], 'after the second press');
	await phone.hangUp(); await lab.ended(phone, other);
}

try {
	const ann = await person('devices_ann'), ben = await person('devices_ben');
	await step('another microphone from the list in the call: the other one hears it at once', async () => {
		await lab.connect(ann, ben);
		const before = await microphone(ann), other = await pick(ann, 'Microphone', 'Fake Audio Input 2');
		assert.notEqual(other, before);
		assert.equal(await microphone(ann), other);
		await ben.sees(ann, { sound: true }, 'with another microphone');
		await ann.hangUp(); await lab.ended(ann, ben);
		await lab.connect(ann, ben);
		assert.equal(await microphone(ann), other, 'the next call uses it, too');
	});
	await step('another speaker: every voice comes out of it, also one that is heard later', async () => {
		const wanted = await pick(ann, 'Speakers', 'Fake Audio Output 2');
		await playsOn(ann, [wanted], wanted);
		await showsWithSound(ben);
		await until('the sound of the shared screen is heard', async () => (await screenSound(ann, ben)) > 0.1);
		await playsOn(ann, [wanted, wanted], wanted);
		await pick(ann, 'Speakers', 'Fake Default Audio Output');
		await playsOn(ann, ['', ''], '');
	}, { fresh: false });
	await step('the microphone is unplugged: another one takes over, and people read which', async () => {
		// The mouse lies where the notes come. Nobody moves it, so it holds up none of them.
		const dock = await ann.page.locator('.call-dock').boundingBox();
		await ann.page.mouse.move(dock.x + dock.width / 2, dock.y - 40);
		await unplug(ann);
		await ann.page.getByText(/^Your microphone is gone\. .+ is in use now\.$/).waitFor();
		await ben.sees(ann, { sound: true }, 'through the one that took over');
	}, { fresh: false });
	await step('it was the only one: people read that nobody hears them, until there is one again', async () => {
		await unplug(ann, { last: true });
		await ann.page.getByText('Nobody hears you until you plug one in or pick another.').waitFor();
		assert.equal(await microphone(ann), null);
		await plugIn(ann);
		await ann.page.getByText(/^You can be heard again, through .+\.$/).waitFor();
		await ben.sees(ann, { sound: true }, 'after it was plugged in again');
		await ann.hangUp(); await lab.ended(ann, ben);
	}, { fresh: false });
	await step('in a call through the server: the same list, the same choice', async () => {
		const eve = await person('devices_eve', { route: 'wabidb' });
		await lab.connect(ann, eve);
		const microphoneTwo = await pick(ann, 'Microphone', 'Fake Audio Input 1');
		assert.equal(await microphone(ann), microphoneTwo);
		await eve.sees(ann, { sound: true }, 'with another microphone');
		const wanted = await pick(ann, 'Speakers', 'Fake Audio Output 1');
		await playsOn(ann, [], wanted);
		await ann.hangUp(); await lab.ended(ann, eve);
	});
	await step('a phone turns its camera around: the other one sees the front camera, then the back one', async () => {
		const pia = await person('devices_pia', { viewport: { width: 390, height: 780 }, touch: true });
		await phoneCameras(pia);
		await lab.connect(pia, ben);
		await turnsAround(pia, ben);
	});
	await step('the same in a call through the server', async () => {
		const pia = await person('devices_pia_far', { viewport: { width: 390, height: 780 }, touch: true, route: 'wabidb' });
		await phoneCameras(pia);
		await lab.connect(pia, ben);
		await turnsAround(pia, ben);
	});
	await step('a picture on a phone stays to see: the only key on it is the picture itself, a long press opens the menu, and a tap makes it bigger', async () => {
		const pia = await person('devices_pia_small', { viewport: { width: 390, height: 780 }, touch: true });
		await lab.connect(ben, pia, true);
		await pia.sees(ben, { camera: 'moving' }, 'in a video call');
		const own = pia.page.locator('.media-tile').filter({ hasText: 'You' });
		await own.waitFor();
		const { keys, name, box } = await own.evaluate((tile) => {
			const place = (one) => one.getBoundingClientRect().toJSON();
			return { keys: [...tile.querySelectorAll('button')].map(place).filter(({ width }) => width), name: place(tile.querySelector('.name')), box: place(tile) };
		});
		assert.deepEqual(keys, [box], 'nothing else to press lies on the picture');
		assert.ok(box.width >= 44 && box.height >= 44, `large enough for a finger: ${JSON.stringify(box)}`);
		assert.ok(name.left >= box.left && name.right <= box.right && name.bottom <= box.bottom, `the name stays on the tile: ${JSON.stringify([name, box])}`);
		const finger = await pia.page.context().newCDPSession(pia.page);
		await finger.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: box.x + 30, y: box.y + 24 }] });
		await pia.page.getByRole('menuitem', { name: 'Make biggest' }).waitFor();
		await finger.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
		await pia.page.keyboard.press('Escape');
		await pia.page.getByRole('menuitem').first().waitFor({ state: 'hidden' });
		await own.tap();
		await until('the tapped picture is the biggest', () => own.evaluate((tile) => {
			const size = (one) => { const { width, height } = one.getBoundingClientRect(); return width * height; };
			const sizes = [tile, ...document.querySelectorAll('.media-tile:not([data-tile-id="local"])')].map((one) => Math.round(size(one)));
			return (tile.querySelector('.press').ariaPressed === 'true' && sizes[0] > Math.max(...sizes.slice(1)) * 1.4) || { picked: tile.querySelector('.press').ariaPressed, sizes };
		}));
		await pia.hangUp(); await lab.ended(ben, pia);
	});
	await step('in a group call, whose pictures come over the server and straight as well: the same, also after the camera was off', async () => {
		const pia = await person('devices_pia_group', { viewport: { width: 390, height: 780 }, touch: true });
		await phoneCameras(pia);
		const { channelId } = await pia.request('create-group', { groupName: 'Phones', userIds: [ben.stable] }, 'group-operation-result');
		await until('ben has the group', () => ben.page.evaluate(async (id) => (await import('/src/lib/groupAccess.ts')).groupMembership.revision(id) !== null, channelId));
		await pia.call('startGroupCall', channelId, 'Phones', true, { invitees: [{ stableUserId: ben.stable, username: ben.name }] });
		await ben.answer();
		await ben.seesInGroup(pia, 'camera', true, 'when the call begins');
		await ben.camera(); // off: the only picture on the screen is the one of the phone
		assert.equal((await ben.state()).videoOff, true);
		for (const one of [pia, ben]) await one.press('openChannelCallPanel');
		await watchCamera(ben);
		await until('ben sees the front camera', async () => { const seen = await ben.page.evaluate(() => window.__camera); return seen.at(-1) === 'front' || seen; });
		await watchCamera(ben);
		await turnButton(pia).click();
		await cameraOf(ben, ['front', 'back'], 'after the press');
		await pia.camera();
		await cameraOf(ben, ['front', 'back', 'none'], 'after the camera went off');
		await pia.camera();
		await cameraOf(ben, ['front', 'back', 'none', 'back'], 'after it was on again');
		await pia.hangUp();
	});
} finally { await lab.stop(); }
end();
