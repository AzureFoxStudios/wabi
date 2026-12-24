// Files keep showing after the owner turns plain file links off, and after a link stopped working
// while the page stayed open: pictures, a video that is playing, sound, a zip preview, a drawing, a
// custom emoji, an avatar, a picture inside text and one behind it, download links, and a file of a
// second saved server. Then: what the app copies, stores and logs holds no link, and signing out
// ends the links. It starts two empty servers of its own with made-up accounts and files.
//
// No test hook shortens a link, so the check makes links end the other way the server has: it hands
// them out for a week and then lowers the setting to an hour, with the app's news of it held back.
// WABI_SMOKE_SCREENSHOTS names a folder for pictures.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateRawSync, crc32 } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createServer } from './browser-check-setup.mjs';
import { emptyServer } from './disposable-server.mjs';
import { waitForAppShell } from './smoke-shell.mjs';
import { waitForState } from './office-state-wait.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const pictures = process.env.WABI_SMOKE_SCREENSHOTS;
const PASSWORD = 'Local-fixture-only-3200!';
const work = mkdtempSync(join(tmpdir(), 'wabi-file-links-'));
const server = await emptyServer({ env: { RUST_LOG: 'debug' } });
const second = await emptyServer();
const backend = server.origin;
let browser, vite;
const done = (name) => console.log(`ok   ${name}`);

async function api(path, { token, method = 'GET', body, headers = {}, base = backend, tries = 20 } = {}) {
	const form = body instanceof FormData || body instanceof Uint8Array;
	const response = await fetch(`${base}/api${path}`, {
		method, headers: { ...(form || body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
		body: body === undefined ? undefined : form ? body : JSON.stringify(body)
	});
	// 60 pictures in a row are more than the server takes from one address at once.
	if (response.status === 429 && tries > 1) {
		await new Promise((resolve) => setTimeout(resolve, 500));
		return api(path, { token, method, body, headers, base, tries: tries - 1 });
	}
	return { status: response.status, body: await response.json().catch(() => null) };
}
async function ok(...args) {
	const answer = await api(...args);
	assert.ok(answer.status < 300, `${args[0]}: ${answer.status} ${JSON.stringify(answer.body)}`);
	return answer.body;
}
async function register(username, base = backend) {
	const body = await ok('/auth/register', { method: 'POST', body: { username, password: PASSWORD }, base });
	return { id: body.user.id, name: body.user.username, token: body.accessToken, refresh: body.refreshToken };
}
async function upload(account, channelId, fileName, mimeType, bytes, base = backend) {
	const begun = await ok('/upload/resumable/init', { method: 'POST', token: account.token, base, body: { fileName, fileSize: bytes.length, mimeType, channelId } });
	const PART = 4 * 1024 * 1024;
	for (let offset = 0; offset < bytes.length; offset += PART) {
		await ok(`/upload/resumable/chunk?uploadId=${begun.uploadId}&offset=${offset}`, { method: 'PUT', token: account.token, base, headers: { 'x-upload-token': begun.uploadToken }, body: bytes.subarray(offset, offset + PART) });
	}
	const { fileUrl } = await ok('/upload/resumable/complete', { method: 'POST', token: account.token, base, body: { uploadId: begun.uploadId, uploadToken: begun.uploadToken } });
	return { fileUrl, fileName, fileSize: bytes.length };
}

/** A zip with one text file, written by hand so that no package is needed. */
function zip(name, text) {
	const data = Buffer.from(text), packed = deflateRawSync(data), crc = crc32(data), file = Buffer.from(name);
	const fields = (parts) => Buffer.concat(parts.map(([size, value]) => { const b = Buffer.alloc(size); b[size === 2 ? 'writeUInt16LE' : 'writeUInt32LE'](value); return b; }));
	const shared = [[2, 20], [2, 0], [2, 8], [2, 0], [2, 0], [4, crc], [4, packed.length], [4, data.length], [2, file.length], [2, 0]];
	const local = Buffer.concat([fields([[4, 0x04034b50], ...shared]), file, packed]);
	const central = Buffer.concat([fields([[4, 0x02014b50], [2, 20], ...shared, [2, 0], [2, 0], [2, 0], [4, 0], [4, 0]]), file]);
	return Buffer.concat([local, central, fields([[4, 0x06054b50], [2, 0], [2, 0], [2, 1], [2, 1], [4, central.length], [4, local.length], [2, 0]])]);
}
const ffmpeg = (name, ...args) => { execFileSync('ffmpeg', ['-loglevel', 'error', '-y', ...args, join(work, name)]); return readFileSync(join(work, name)); };
const picture = (color) => ffmpeg(`${color}.png`, '-f', 'lavfi', '-i', `color=${color}:s=320x200:d=1`, '-frames:v', '1');
const DXF = ['0', 'SECTION', '2', 'ENTITIES', '0', 'LINE', '8', '0', '10', '0', '20', '0', '11', '100', '21', '80', '0', 'LINE', '8', '0', '10', '100', '20', '0', '11', '0', '21', '80', '0', 'ENDSEC', '0', 'EOF', ''].join('\n');

try {
	const owner = await register('owner_fixture');
	const member = await register('member_fixture');
	const other = await register('second_owner', second.origin);
	const room = (await ok('/channels', { method: 'POST', token: owner.token, body: { name: 'files-fixture', channel_type: 'text' } })).id;
	const secondRoom = (await ok('/channels', { method: 'POST', token: other.token, base: second.origin, body: { name: 'second-files', channel_type: 'text' } })).id;
	await api(`/channels/${room}/join`, { method: 'POST', token: member.token, body: {} });

	// Noise does not compress, so the video is too big to be loaded in one go.
	const film = ffmpeg('film.webm', '-f', 'lavfi', '-i', 'testsrc2=s=256x144:r=10:d=90,noise=alls=100:allf=t', '-c:v', 'libvpx', '-deadline', 'realtime', '-cpu-used', '8', '-b:v', '3M', '-g', '10');
	const sound = ffmpeg('sound.ogg', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=4', '-c:a', 'libvorbis');
	const files = {};
	for (const [key, ...file] of [
		['red', 'red.png', 'image/png', picture('red')], ['blue', 'blue.png', 'image/png', picture('blue')], ['green', 'green.png', 'image/png', picture('green')],
		['late', 'late.png', 'image/png', picture('orange')], ['film', 'film.webm', 'video/webm', film], ['sound', 'sound.ogg', 'audio/ogg', sound],
		['zip', 'papers.zip', 'application/zip', zip('hello.txt', 'text inside the archive')], ['drawing', 'plan.dxf', 'application/dxf', Buffer.from(DXF)],
		['paper', 'paper.pdf', 'application/pdf', Buffer.from('%PDF-1.4 made up')]
	]) files[key] = await upload(owner, room, ...file);
	const secondFile = await upload(other, secondRoom, 'second.png', 'image/png', picture('purple'), second.origin);
	const form = (fields, file, name) => { const data = new FormData(); for (const [key, value] of Object.entries(fields)) data.set(key, value); data.set(name, new Blob([file], { type: 'image/png' }), 'p.png'); return data; };
	await ok('/emoji/upload', { method: 'POST', token: owner.token, body: form({ name: 'fixturemoji', displayName: 'Fixture', artist: '', category: 'custom', type: 'emoji' }, picture('yellow'), 'file') });
	const avatar = (await ok('/upload-profile-picture', { method: 'POST', token: owner.token, body: form({}, picture('pink'), 'profilePicture') })).profilePictureUrl;
	assert.ok(avatar?.startsWith('/uploads/'));

	const stepup = (await ok('/auth/stepup', { method: 'POST', token: owner.token, body: { password: PASSWORD } })).stepupToken;
	assert.ok(stepup);
	const setRules = (rules, base = backend) => ok('/admin/policies/upload_links', { method: 'POST', token: base === backend ? owner.token : other.token, base, headers: base === backend ? { 'x-stepup-token': stepup } : {}, body: rules });
	const plainRequests = async () => (await ok('/admin/policies/upload_links', { token: owner.token })).plainLinkRequestsSinceStart;

	process.env.VITE_SOCKET_URL = backend;
	process.env.VITE_WABI_LOCAL_MOCK = '0';
	vite = await createServer({ root, server: { host: '127.0.0.1', port: 0, open: false } });
	await vite.listen();
	browser = await chromium.launch({ executablePath: process.env.WABI_SMOKE_CHROMIUM_PATH || undefined, args: ['--autoplay-policy=no-user-gesture-required'] });

	async function open(viewport = { width: 1440, height: 1000 }) {
		const context = await browser.newContext({ viewport, deviceScaleFactor: 1 });
		await context.grantPermissions(['clipboard-read', 'clipboard-write']);
		const page = await context.newPage();
		page.setDefaultTimeout(20_000);
		page.setDefaultNavigationTimeout(90_000);
		page.fileAnswers = [];
		page.on('response', (response) => { if ([backend, second.origin].some((origin) => response.url().startsWith(`${origin}/uploads/`))) page.fileAnswers.push([response.status(), response.url()]); });
		await page.addInitScript(({ servers }) => {
			for (const [origin, account] of servers) {
				const scope = encodeURIComponent(origin);
				if (sessionStorage.getItem(`fixture:${scope}`)) continue;
				sessionStorage.setItem(`fixture:${scope}`, '1');
				sessionStorage.setItem(`wabi_auth_token:${scope}`, account.token);
				localStorage.setItem(`wabi_username:${scope}`, account.name);
				localStorage.setItem(`wabi_db_user_id:${scope}`, String(account.id));
			}
		}, { servers: [[backend, owner], [second.origin, other]] });
		await page.goto(`http://127.0.0.1:${vite.httpServer.address().port}`, { waitUntil: 'networkidle' });
		await waitForAppShell(page);
		await goToRoom(page);
		return page;
	}
	/** Open a room from the list, as a person does. */
	async function goToRoom(page, name = 'files-fixture') {
		const channels = page.locator('.mobile-bottom-nav .mnav-tab[data-nav="channels"]');
		if (await channels.isVisible()) await channels.click();
		await page.getByRole('button', { name: new RegExp(name) }).first().click();
		await page.locator('.stage-bar').waitFor({ state: 'visible' });
	}
	const send = (page, type, text, fields) => page.evaluate(async ({ room, type, text, fields }) => (await import('/src/lib/messageStore.ts')).sendMessage(room, text, type, fields), { room, type, text, fields });
	const nameOf = (file) => file.fileUrl.split('/').pop();
	/** The picture of this file is drawn, not only in the page. */
	const drawn = (page, file, within = 'img') => page.waitForFunction(({ name, within }) => [...document.querySelectorAll(within)].some((img) => img.currentSrc.includes(name) && img.complete && img.naturalWidth > 1), { name: nameOf(file), within });
	const signedNow = (page, file) => page.waitForFunction((name) => [...document.querySelectorAll('img')].some((img) => img.currentSrc.includes(name) && img.currentSrc.includes('lk=1') && img.naturalWidth > 1), nameOf(file));
	const shot = async (page, name) => { if (pictures) await page.screenshot({ path: join(pictures, `${name}.png`) }); };
	/** As if this page never heard that the setting changed. */
	const deaf = (page) => page.evaluate(async () => { const { socket } = await import('/src/lib/socket.ts'); let now; socket.subscribe((value) => { now = value; })(); now.off('upload-links-updated'); });

	// ── Plain links work, as before ────────────────────────────────────────────
	const page = await open();
	await page.evaluate(async (picture) => { const { socket } = await import('/src/lib/socket.ts'); let now; socket.subscribe((value) => { now = value; })(); now.emit('update-profile', { profilePicture: picture }); }, avatar);
	await send(page, 'file', 'Shared: red.png', files.red);
	await send(page, 'file', 'Shared 2 files', { files: [files.blue, files.green] });
	for (const key of ['film', 'sound', 'zip', 'drawing', 'paper']) await send(page, 'file', `Shared: ${files[key].fileName}`, files[key]);
	await send(page, 'text', 'an emoji of ours :fixturemoji:', {});
	for (const file of [files.red, files.blue, files.green]) await drawn(page, file);
	assert.equal(await plainRequests(), 0, `an updated app is not counted as an old one: ${JSON.stringify(page.fileAnswers.filter(([, url]) => !url.includes('?')))}`);
	assert.ok(page.fileAnswers.every(([status, url]) => status < 400 && !url.includes('lk=1')), 'nothing is signed while plain links work');
	done('with plain links on, files show as before and the counter stays at 0');

	// ── The owner turns them off while the page is open ────────────────────────
	await setRules({ linkHours: 168 });
	await setRules({ plainLinksWork: false });
	await setRules({ plainLinksWork: false }, second.origin);
	assert.equal((await fetch(`${backend}${files.red.fileUrl}`)).status, 401);
	await send(page, 'file', 'Shared: late.png', files.late);
	await signedNow(page, files.late);
	done('a picture sent after the switch shows through a link, without a reload');

	// ── Many pictures, and an address of somebody else's site ──────────────────
	const many = (await ok('/channels', { method: 'POST', token: owner.token, body: { name: 'many-pictures', channel_type: 'text' } })).id;
	const gallery = [], teal = picture('teal');
	for (let at = 0; at < 60; at += 1) gallery.push(await upload(owner, many, `p${at}.png`, 'image/png', teal));
	const sayIn = (page, room, type, text, fields) => page.evaluate(async ({ room, type, text, fields }) => (await import('/src/lib/messageStore.ts')).sendMessage(room, text, type, fields), { room, type, text, fields });
	await goToRoom(page, 'many-pictures');
	for (let at = 0; at < gallery.length; at += 4) await sayIn(page, many, 'file', 'Shared 4 files', { files: gallery.slice(at, at + 4) });
	const foreign = `http://127.0.0.1:9/steal,${files.red.fileUrl}`;
	await sayIn(page, many, 'text', `read this ${foreign} please`, {});
	const full = await open();
	const askedBefore = full.fileAnswers.length;
	await goToRoom(full, 'many-pictures');
	await waitForState(full, async (names) => {
		const list = document.querySelector('.messages-container, .message-list, .chat-surface');
		for (const part of [0, 0.25, 0.5, 0.75, 1]) {
			for (const box of [list, ...(list?.querySelectorAll('*') ?? [])]) if (box && box.scrollHeight > box.clientHeight + 200) box.scrollTop = box.scrollHeight * part;
			await new Promise((resolve) => setTimeout(resolve, 60));
		}
		const shown = (name) => [...document.querySelectorAll('img')].some((img) => img.currentSrc.includes(name) && img.complete && img.naturalWidth > 1);
		window.__shown = names.filter(shown).length;
		return names.every(shown);
	}, gallery.map(nameOf), { timeout: 60_000, interval: 500 }).catch(async (error) => { throw new Error(`only ${await full.evaluate(() => window.__shown)} of ${gallery.length} pictures show: ${error.message}`); });
	assert.deepEqual(full.fileAnswers.slice(askedBefore).filter(([status]) => status === 401), [], 'no file is asked for before its link is there');
	const written = await full.evaluate((start) => [...document.querySelectorAll('a[href]')].map((link) => link.getAttribute('href')).filter((href) => href.startsWith(start)), 'http://127.0.0.1:9/');
	assert.ok(written.length > 0 && written.every((href) => !href.includes('ls=') && !href.includes('lk=')), `a link never goes into another site's address: ${written}`);
	// A profile picture that tries to put its own rules, with a file of this server in them, into a style.
	const overlay = await full.evaluate(async (path) => {
		const { overlayStyle } = await import('/src/lib/overlayStyle.ts');
		const box = document.body.appendChild(document.createElement('span'));
		box.setAttribute('style', overlayStyle({ overlayUrl: `https://pics.example/a);--q:'http://127.0.0.1:9/pwn?url(${path})';background-image:image-set(var(--q) 1x);--z:(` }));
		await new Promise((resolve) => setTimeout(resolve, 500));
		return [box.getAttribute('style'), box.style.getPropertyValue('--q')];
	}, files.red.fileUrl);
	assert.ok(!overlay[0].includes('ls=') && overlay[1] === '', `a profile picture adds no rules and gets no link: ${overlay}`);
	await full.context().close();
	await goToRoom(page);
	done('60 pictures in one room all show, and no other site is given a link');

	const strict = await open();
	const everything = async (page, label) => {
		for (const file of [files.red, files.blue, files.green, files.late]) await drawn(page, file);
		await page.waitForFunction(() => [...document.querySelectorAll('img.emote, img.emoji-inline')].some((img) => img.naturalWidth > 1));
		await page.waitForFunction((name) => [...document.querySelectorAll('img')].some((img) => img.currentSrc.includes(name) && img.naturalWidth > 1), avatar.split('/').pop());
		await page.waitForFunction(() => { const v = document.querySelector('video'); return v && v.readyState >= 1 && v.duration > 60; });
		await page.waitForFunction(() => { const a = document.querySelector('audio'); return a && (a.readyState >= 1 || a.preload === 'none'); });
		done(label);
	};
	await everything(strict, 'a fresh page shows every kind of file with plain links off');
	await shot(strict, 'files-desktop');

	const sound1 = await strict.evaluate(async () => { const a = document.querySelector('audio'); a.muted = true; await a.play(); a.pause(); return a.duration; });
	assert.ok(sound1 > 3);
	await strict.getByRole('button', { name: 'Preview ZIP contents' }).click();
	await strict.getByText('hello.txt').first().waitFor();
	await strict.getByText('Activate CAD document preview').click();
	await strict.getByText('2 entities').first().waitFor();
	assert.ok(strict.fileAnswers.some(([status, url]) => status === 200 && url.includes(nameOf(files.drawing)) && url.includes('lk=1')));
	done('sound plays, the zip preview lists what is inside, and a drawing loads');
	const link = await strict.waitForFunction((name) => { const a = [...document.querySelectorAll('a[href]')].find((a) => a.href.includes(name)); return a?.href.includes('lk=1') && a.href; }, nameOf(files.paper));
	assert.equal((await fetch(await link.jsonValue())).status, 200);
	done('a download link in the page opens the file');

	// Whatever puts an address in the page without asking the link code first.
	await strict.evaluate(({ red, second, blue }) => {
		const box = document.createElement('div'); box.id = 'raw-fixture';
		box.innerHTML = `<img id="raw-second" src="${second}"><img id="raw-red" src="${red}"><div id="raw-css" style="width:40px;height:40px;background-image:url('${blue}')"></div>`;
		document.body.append(box);
	}, { red: `${backend}${files.red.fileUrl}`, second: `${second.origin}${secondFile.fileUrl}`, blue: `${backend}${files.blue.fileUrl}` });
	await strict.waitForFunction(() => ['raw-red', 'raw-second'].every((id) => document.getElementById(id).naturalWidth > 0) && document.getElementById('raw-css').style.backgroundImage.includes('lk=1'));
	const accounts = await strict.evaluate(() => ['raw-red', 'raw-second'].map((id) => new URL(document.getElementById(id).src).searchParams.get('lsi')));
	assert.notEqual(accounts[0], accounts[1], 'each server gets the link of its own sign-in');
	done('pictures in text, backgrounds and a second saved server are looked after too');

	// ── The links stop working while the page stays open ───────────────────────
	await deaf(strict);
	const oldLink = await strict.evaluate((name) => [...document.querySelectorAll('img')].find((img) => img.currentSrc.includes(name)).currentSrc, nameOf(files.red));
	await strict.evaluate(async () => { const v = document.querySelector('video'); v.scrollIntoView(); v.muted = true; await v.play(); });
	await strict.waitForFunction(() => document.querySelector('video').currentTime > 0.5);
	const before = strict.fileAnswers.length;
	await setRules({ linkHours: 1 });
	assert.equal((await fetch(oldLink)).status, 401, 'the old link is over');
	// Far ahead of what is loaded: the player has to ask the server again.
	await strict.evaluate(() => { document.querySelector('video').currentTime = 70; });
	await strict.waitForFunction(() => { const v = document.querySelector('video'); return !v.error && !v.paused && v.currentTime > 70.3 && v.currentTime < 80 && v.readyState >= 2; }, undefined, { timeout: 30_000 });
	assert.ok(strict.fileAnswers.slice(before).some(([status]) => status === 401), 'the player was refused once');
	done('a playing video goes on where it was after its link ended');
	await strict.evaluate(() => document.querySelector('video').pause());

	await strict.evaluate((address) => { const img = document.createElement('img'); img.id = 'raw-again'; img.src = address; img.onerror = () => { img.dataset.failed = '1'; }; document.body.append(img); }, oldLink);
	await strict.waitForFunction(() => document.getElementById('raw-again').naturalWidth > 0);
	assert.equal(await strict.evaluate(() => document.getElementById('raw-again').dataset.failed), undefined, 'the screen never hears of an error that was put right');
	done('a picture drawn with an ended link gets a new one');
	await goToRoom(strict, 'general');
	await strict.waitForFunction((name) => ![...document.querySelectorAll('.message-content img, .chat-surface img')].some((img) => img.currentSrc.includes(name)), nameOf(files.blue));
	await goToRoom(strict);
	await everything(strict, 'going away and coming back shows everything again');

	// A file that really is gone still says so to the screen.
	await strict.evaluate((address) => { const img = document.createElement('img'); img.id = 'raw-gone'; img.onerror = () => { img.dataset.failed = '1'; }; img.src = address; document.body.append(img); }, `${backend}/uploads/never-was.png`);
	await strict.waitForFunction(() => document.getElementById('raw-gone').dataset.failed === '1');
	done('a file that is not there is still an error');

	// ── What leaves the page ───────────────────────────────────────────────────
	await strict.locator(`img[src*="${nameOf(files.red)}"]`).first().click();
	const viewer = strict.getByRole('dialog').filter({ has: strict.getByRole('button', { name: 'More actions' }) });
	await viewer.waitFor();
	const opened = viewer.locator(`img[src*="${nameOf(files.red)}"]`);
	await opened.evaluate((img) => img.decode());
	assert.match(await opened.evaluate((img) => img.currentSrc), /[?&]ls=/, 'the viewer shows the picture through its link');
	await shot(strict, 'picture-open');
	await viewer.getByRole('button', { name: 'More actions' }).click();
	await strict.getByRole('menuitem', { name: /copy.*link/i }).click();
	await strict.waitForTimeout(300);
	const copied = await strict.evaluate(() => navigator.clipboard.readText());
	assert.equal(copied, `${backend}${files.red.fileUrl}`);
	await strict.keyboard.press('Escape');
	await send(strict, 'text', `look: ${oldLink}`, {});
	await send(strict, 'file', 'Shared: again', { ...files.red, fileUrl: new URL(oldLink).pathname + new URL(oldLink).search });
	await strict.getByText(`look: ${backend}${files.red.fileUrl}`).first().waitFor();
	done('"copy link" and sent messages hold the plain address');

	// A window of its own is a page of its own: it borrows the sign-in and asks for its own links.
	const [popup] = await Promise.all([
		strict.waitForEvent('popup'),
		strict.evaluate(async (id) => (await import('/src/lib/detachedPanels.ts')).openChannelWindow({ id, name: 'files' }), room)
	]);
	popup.setDefaultTimeout(60_000);
	for (const file of [files.red, files.blue, files.green]) await drawn(popup, file);
	const inWindow = await popup.evaluate((name) => [...document.querySelectorAll('img')].find((img) => img.currentSrc.includes(name)).currentSrc, nameOf(files.red));
	assert.match(inWindow, /[?&]ls=/, 'the window shows the picture through its link');
	assert.equal((await fetch(`${backend}${files.red.fileUrl}`)).status, 401, 'fixture: plain links are off');
	await shot(popup, 'files-window');
	await popup.close();
	done('a channel in a window of its own shows its pictures too');

	const phone = await open({ width: 390, height: 800 });
	await everything(phone, 'the same at phone width');
	await shot(phone, 'files-phone');

	// ── Signing out ends this sign-in's links ──────────────────────────────────
	const mine = await phone.evaluate((name) => [...document.querySelectorAll('img')].find((img) => img.currentSrc.includes(name)).currentSrc, nameOf(files.red));
	assert.equal((await fetch(mine)).status, 200);
	const told = phone.waitForResponse((response) => response.url().endsWith('/api/auth/logout'), { timeout: 15_000 });
	await phone.keyboard.press('Control+Shift+O');
	assert.equal((await told).status(), 200);
	assert.equal((await fetch(mine)).status, 401);
	done('signing out in the app tells the server, and its links end');

	// ── No link is kept anywhere on the server ─────────────────────────────────
	const secret = new URL(oldLink).searchParams.get('ls');
	const kept = [];
	let logged = '';
	const search = (folder) => {
		for (const name of readdirSync(folder)) {
			const path = join(folder, name);
			if (statSync(path).isDirectory()) { search(path); continue; }
			const bytes = readFileSync(path);
			if (path.startsWith(server.logs)) logged += bytes.toString('latin1');
			if (bytes.includes(secret) || bytes.includes('lk=1&') || /[?&]ls=[0-9a-f]{64}/.test(bytes.toString('latin1'))) kept.push(path);
		}
	};
	if (server.data) { search(server.data); search(server.logs); }
	assert.deepEqual(kept, []);
	assert.ok(!server.data || logged.includes('/uploads/'), 'the log names the files that were asked for, so the search meant something');
	done('no link in the log, the database or a settings file');
} catch (error) {
	console.error(error);
	for (const [index, page] of (browser?.contexts() ?? []).flatMap((context) => context.pages()).entries()) {
		console.error(`page ${index}`, JSON.stringify(page.fileAnswers?.slice(-8).map(([status, url]) => [status, url.split('/').pop().slice(0, 60)])));
		console.error(await page.evaluate(() => [...document.querySelectorAll('video, audio')].map((p) => ({ tag: p.tagName, ready: p.readyState, duration: p.duration, at: p.currentTime, paused: p.paused, seeking: p.seeking, seekable: p.seekable.length && p.seekable.end(0), network: p.networkState, error: p.error?.message, src: p.getAttribute('src') ?? p.querySelector('source')?.src, preload: p.preload }))).catch(() => null));
		if (pictures) await page.screenshot({ path: join(pictures, `failed-${index}.png`) }).catch(() => {});
	}
	process.exitCode = 1;
} finally {
	await browser?.close();
	await vite?.close();
	await Promise.all([server.stop(), second.stop()]);
	rmSync(work, { recursive: true, force: true });
}
process.exit(process.exitCode ?? 0);
