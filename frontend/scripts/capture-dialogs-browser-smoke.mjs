// The voice recorder and the camera, with Chromium's fake devices: the microphone and the camera are
// on only while something is being recorded or framed, and a cancelled take never comes back.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { chromium } from 'playwright';
import { appPage, createServer } from './browser-check-setup.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const scratch = await mkdtemp('/tmp/wabi-capture-dialogs-');
const entry = `
import '${appPage}';
import { mount } from 'svelte';
import { writable } from 'svelte/store';
import Host from 'virtual:capture-host.svelte';
window.asked = 0;
window.tracks = [];
const real = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
navigator.mediaDevices.getUserMedia = async (wanted) => {
	window.asked++;
	if (window.slow) await new Promise((resolve) => setTimeout(resolve, 600));
	const stream = await real(wanted);
	window.tracks.push(...stream.getTracks());
	return stream;
};
window.live = () => window.tracks.filter((track) => track.readyState === 'live').length;
window.sent = [];
const which = writable('');
window.show = (name) => which.set(name);
mount(Host, { target: document.body, props: { which, sent: (blob) => window.sent.push(blob.size) } });
window.ready = true;
`;
const host = `
<script>
	import AudioRecorder from '/src/lib/components/AudioRecorder.svelte';
	import CameraCapture from '/src/lib/components/CameraCapture.svelte';
	export let which;
	export let sent;
</script>
<AudioRecorder isOpen={$which === 'audio'} on:close={() => which.set('')} on:send={(event) => sent(event.detail)} />
<CameraCapture isOpen={$which === 'camera'} on:close={() => which.set('')} on:capture={(event) => sent(event.detail)} />
`;
const plugin = {
	name: 'capture-dialogs-fixture', enforce: 'pre',
	resolveId(id) {
		if (id === '/capture-entry.js' || id === '$app/environment') return `\0${id}`;
		if (id === 'virtual:capture-host.svelte') return `${root}src/__capture-host.svelte`;
	},
	load(id) {
		if (id === '\0/capture-entry.js') return entry;
		if (id === '\0$app/environment') return 'export const browser = true, dev = true, building = false, version = "check";';
		if (id === `${root}src/__capture-host.svelte`) return host;
	},
	configureServer(server) {
		server.middlewares.use((request, response, next) => {
			if (request.url !== '/capture') return next();
			response.setHeader('Content-Type', 'text/html');
			response.end('<!doctype html><html><body><script type="module" src="/capture-entry.js"></script></body></html>');
		});
	}
};

let browser, vite;
try {
	vite = await createServer({ root, configFile: false, cacheDir: `${scratch}/vite-cache`, resolve: { alias: { $lib: `${root}src/lib` } }, plugins: [plugin, svelte({ configFile: false })], server: { host: '127.0.0.1', port: 0, open: false } });
	await vite.listen();
	browser = await chromium.launch({ headless: false, executablePath: process.env.WABI_SMOKE_CHROMIUM_PATH, args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] });
	const page = await browser.newPage({ viewport: { width: 1000, height: 760 } });
	// What makes the browser look at the sound system: in the Linux app the window stands still until that answers.
	await page.addInitScript(() => {
		window.looks = 0; window.lists = 0;
		const media = navigator.mediaDevices, { addEventListener: add, removeEventListener: remove, enumerateDevices: list } = media;
		media.addEventListener = (type, ...rest) => { if (type === 'devicechange') window.looks += 1; return add.call(media, type, ...rest); };
		media.removeEventListener = (type, ...rest) => { if (type === 'devicechange') window.looks -= 1; return remove.call(media, type, ...rest); };
		media.enumerateDevices = async () => {
			window.lists += 1;
			const { slowList, onlyThis } = window;
			if (slowList) await new Promise((resolve) => setTimeout(resolve, 500));
			return onlyThis ? [{ kind: 'audioinput', deviceId: onlyThis, label: onlyThis }] : list.call(media);
		};
	});
	page.setDefaultTimeout(10_000); page.setDefaultNavigationTimeout(90_000);
	const errors = [];
	page.on('pageerror', (error) => errors.push(error.message));
	await page.goto(`http://127.0.0.1:${vite.httpServer.address().port}/capture`);
	await page.waitForFunction(() => window.ready, null, { timeout: 90_000 });
	const show = (name) => page.evaluate((next) => window.show(next), name);
	const live = () => page.evaluate(() => window.live());
	const button = (name) => page.getByRole('button', { name, exact: true });
	const settle = () => page.waitForTimeout(500);

	const looks = () => page.evaluate(() => window.looks), lists = () => page.evaluate(() => window.lists);

	await settle();
	assert.deepEqual([await looks(), await lists()], [0, 0], 'a recorder nobody opened leaves the sound system alone');
	await show('audio'); await button('Stop').waitFor(); await page.waitForTimeout(1300);
	assert.equal(await looks(), 1, 'an open one notices a new microphone');
	const once = await lists();
	assert.ok(once > 0);
	assert.equal(await live(), 1, 'one microphone while recording');
	await button('Stop').click(); await button('Send').waitFor(); await settle();
	assert.equal(await live(), 0, 'the microphone is off while the take is played back');
	await button('Re-record').click(); await button('Stop').waitFor(); await settle();
	assert.equal(await live(), 1, 'recording again opens one microphone, not two');
	await button('Cancel').click(); await settle();
	assert.equal(await live(), 0, 'cancelling turns the microphone off');
	assert.equal(await looks(), 0, 'and it stops listening');
	await show('audio'); await settle();
	assert.ok(await lists() > once, 'it looks again for microphones that came meanwhile');
	assert.equal(await button('Send').count(), 0, 'a cancelled take is gone when the recorder opens again');
	await button('Stop').click(); await button('Send').focus(); await page.keyboard.press('Enter'); await settle();
	assert.equal((await page.evaluate(() => window.sent)).length, 1, 'Enter on Send sends');
	assert.equal(await live(), 0);

	await page.evaluate(() => { window.slow = true; }); await show('audio'); await page.waitForTimeout(250); await show('');
	await page.waitForTimeout(1200);
	assert.equal(await live(), 0, 'closing before the browser answers leaves no microphone on');
	await show('camera'); await page.waitForTimeout(250); await show(''); await page.waitForTimeout(1200);
	assert.equal(await live(), 0, 'nor a camera');
	await page.evaluate(() => { window.slow = false; });

	await page.evaluate(() => { window.slowList = true; }); await show('audio'); await page.waitForTimeout(200); await show('');
	await page.waitForTimeout(800);
	const before = await lists();
	await page.evaluate(() => { window.slowList = false; }); await show('audio'); await settle();
	assert.ok(await lists() > before, 'closed while it was still looking: the next time it looks again');
	await show(''); await settle();
	await page.evaluate(() => { window.onlyThis = 'pulled out'; }); await show('audio'); await settle();
	assert.equal(await button('Stop').count(), 0, 'a microphone that is not there records nothing');
	await show(''); await page.evaluate(() => { window.onlyThis = ''; }); await show('audio'); await button('Stop').waitFor();
	await show(''); await settle();
	assert.equal(await live(), 0, 'the next time it takes one that is there');

	const shutter = page.getByRole('button', { name: 'Take photo', exact: true, disabled: false });
	await show('camera'); await shutter.waitFor(); await settle();
	assert.equal(await live(), 1, 'one camera while framing');
	await shutter.click(); await page.getByRole('button', { name: 'Retake', exact: true }).waitFor(); await settle();
	assert.equal(await live(), 0, 'the camera is off while the photo is looked at');
	await button('Retake').click(); await shutter.waitFor(); await settle();
	assert.equal(await live(), 1);
	await shutter.click(); await button('Send').click(); await settle();
	assert.equal((await page.evaluate(() => window.sent)).length, 2);
	assert.equal(await live(), 0);
	assert.deepEqual(errors, []);
	console.log('PASS capture dialogs: devices on only while in use, cancelled takes stay gone');
} finally {
	await browser?.close();
	await vite?.close();
	await rm(scratch, { recursive: true, force: true });
}
