// The devices of a call: another microphone and another speaker from the list in the call, the sound of a shared
// screen, and a microphone that is unplugged.
// Real browser pages with Chromium's made-up microphones and speakers, and an empty server of its own.
//   node scripts/call-devices-browser-smoke.mjs
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { callWalk, startCallLab, until } from './call-lab.mjs';

const lab = await startCallLab(chromium, { mode: 'auto' });
const { step, person, end } = callWalk(lab, 'auto');

/** Picks a row in the call's list, More › "Microphone and speakers…". Returns the device, once the list shows it as the one in use. */
async function pick({ page }, group, wanted) {
	await page.locator('.call-dock, .docked-bar').first().waitFor();
	const small = page.locator('.docked-bar'); // a call that is not open on the screen stands in a corner
	if (await small.isVisible()) await small.getByRole('button', { name: 'Open' }).click();
	await page.locator('.call-dock').getByRole('button', { name: 'More' }).click();
	await page.getByRole('menuitem', { name: 'Microphone and speakers…' }).click();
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
} finally { await lab.stop(); }
end();
