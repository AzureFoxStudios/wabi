// A photo and a film sent in a room, in Chromium with a real server: what somebody else downloads has no
// place in it, unless the sender wants to keep it. And the pictures look the same with and without it.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createServer } from './browser-check-setup.mjs';
import { emptyServer } from './disposable-server.mjs';
import { waitForAppShell } from './smoke-shell.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const FILES = `${root}test/fixtures/place/`;
/** The made-up place, as it stands in the files. */
const PLACE = /ATLANTIC|30,0\.9463W|-030\.0158/;
const backend = await emptyServer();
let browser, vite;
try {
	const register = async (username) => {
		const answer = await fetch(`${backend.origin}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username, password: 'Local-photo-fixture-4711!' }) });
		assert.equal(answer.status, 200);
		return answer.json();
	};
	const [account, friend] = [await register('photo_sender'), await register('photo_friend')];
	process.env.VITE_SOCKET_URL = backend.origin;
	process.env.VITE_WABI_LOCAL_MOCK = '0';
	vite = await createServer({ root, server: { host: '127.0.0.1', port: 0, open: false } });
	await vite.listen();
	browser = await chromium.launch({ headless: false, executablePath: process.env.WABI_SMOKE_CHROMIUM_PATH });
	const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
	page.setDefaultTimeout(20_000);
	await page.addInitScript(({ backend, account }) => {
		const scope = encodeURIComponent(backend);
		sessionStorage.setItem(`wabi_auth_token:${scope}`, account.accessToken);
		localStorage.setItem(`wabi_username:${scope}`, account.user.username);
		localStorage.setItem(`wabi_db_user_id:${scope}`, String(account.user.id));
		localStorage.setItem('notificationsEnabled', 'false');
	}, { backend: backend.origin, account });
	await page.goto(`http://127.0.0.1:${vite.httpServer.address().port}`, { waitUntil: 'domcontentloaded', timeout: 90_000 });
	await waitForAppShell(page);

	/** Sends the file as a person does, and gives what the friend downloads. */
	const send = async (name) => {
		const input = page.locator('input[data-media-input]').first();
		await input.waitFor({ state: 'attached' });
		await input.setInputFiles(FILES + name);
		const uploaded = page.waitForResponse((response) => response.url().endsWith('/api/upload/resumable/complete') && response.ok());
		await page.locator('[data-composer-send], .composer__send').first().click();
		const { fileUrl } = await (await uploaded).json();
		const download = await fetch(new URL(fileUrl, backend.origin), { headers: { Authorization: `Bearer ${friend.accessToken}` } });
		assert.equal(download.status, 200);
		const bytes = Buffer.from(await download.arrayBuffer());
		await page.locator('[data-message-id]').filter({ has: page.locator(`[src*="${fileUrl.split('/').pop()}"], [href*="${fileUrl.split('/').pop()}"]`) }).first().waitFor();
		return bytes;
	};
	const choose = (out) => page.evaluate(async (value) => (await import('/src/lib/privacy/photoPlace.ts')).setPhotoPlaceOut(value), out);

	for (const name of ['photo.jpg', 'film.mp4']) {
		const original = await readFile(FILES + name);
		assert.match(original.toString('latin1'), PLACE, `${name} says where it was taken`);
		await choose(false);
		assert.ok((await send(name)).equals(original), `${name}: whoever keeps the place sends the file as it is`);
		await choose(true);
		const sent = await send(name);
		assert.doesNotMatch(sent.toString('latin1'), PLACE, `${name}: the friend cannot read the place`);
		assert.equal(sent.length, original.length);
	}

	for (const name of ['photo.jpg', 'photo.png', 'photo.webp', 'photo.avif', 'raw-profiles.png']) {
		const bytes = [...await readFile(FILES + name)];
		const seen = await page.evaluate(async (bytes) => {
			const { takePlaceOut } = await import('/src/lib/privacy/placeInFile.ts');
			const file = new Blob([new Uint8Array(bytes)]);
			const look = async (blob) => {
				const picture = await createImageBitmap(blob), canvas = Object.assign(document.createElement('canvas'), { width: picture.width, height: picture.height });
				const draw = canvas.getContext('2d');
				draw.drawImage(picture, 0, 0);
				return `${picture.width}×${picture.height} ${draw.getImageData(0, 0, picture.width, picture.height).data.join()}`;
			};
			const before = await look(file), after = await look((await takePlaceOut(file)).blob);
			return { same: before === after, size: before.split(' ')[0] };
		}, bytes);
		assert.ok(seen.same, `${name} looks the same`);
		if (name === 'photo.jpg') assert.equal(seen.size, '32×48', 'and is still turned');
	}
	console.log('PASS photos and films go without their place, look the same, and keep it for whoever wants that');
} finally {
	await browser?.close();
	await vite?.close();
	await backend.stop();
}
