// Two accounts and an actual Wabi server, using a fresh disposable data directory.
// WABI_SMOKE_SERVER_BINARY=... WABI_E2E_SHOTS=... node scripts/expressions-browser-smoke.mjs
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { chromium } from 'playwright';
import JSZip from 'jszip';
import { createServer } from './browser-check-setup.mjs';
import { emptyServer } from './disposable-server.mjs';
import { waitForAppShell } from './smoke-shell.mjs';

if (process.env.WABI_E2E_URL) throw new Error('This test only runs on an isolated local server');
const shots = await mkdtemp((process.env.WABI_E2E_SHOTS ?? tmpdir()) + '/wabi-expressions-');
const server = await emptyServer();
const proxy = Object.fromEntries(['/api', '/socket.io', '/uploads', '/health', '/readyz'].map(path =>
	[path, { target: server.origin, ws: path === '/socket.io' }]));
const vite = process.env.WABI_SMOKE_STATIC === '1' ? undefined : await createServer({ server: { host: '127.0.0.1', port: 0, proxy } });
const password = randomUUID();
const checks = [], errors = [], requests = [];
const ok = message => { checks.push(message); console.log('ok  ' + message); };
let browser, page, peer, phone, base;
const composer = tab => tab.locator('.chat-container .composer__input');
const rows = tab => tab.locator('.suggestions [role=option]');
const picker = tab => tab.locator('.emoji-picker');
const firstSticker = tab => tab.locator('.sticker-player').first();
const send = async tab => {
	await tab.locator('.chat-container .composer__send').click();
	await tab.waitForFunction(() => document.querySelector('.chat-container .composer__input')?.value === '');
};
const shot = (tab, name) => tab.screenshot({ path: shots + '/' + name + '.png' });
async function go(tab, room) {
	const link = tab.getByText(room, { exact: true }).first();
	const channels = tab.locator('.mobile-bottom-nav .mnav-tab[data-nav="channels"]');
	// Just after a reload the page is still putting itself together, so one look is not enough.
	for (const end = Date.now() + 20_000; ;) {
		if (!(await link.isVisible()) && await channels.isVisible()) await channels.tap();
		try { return await link.click({ timeout: 3_000 }); } catch (error) { if (Date.now() > end) throw error; }
	}
}
async function api(path, token, body) {
	const form = body instanceof FormData;
	const response = await fetch(server.origin + path, {
		method: 'POST',
		headers: { ...(form ? {} : { 'Content-Type': 'application/json' }), ...(token ? { Authorization: 'Bearer ' + token } : {}) },
		body: form ? body : JSON.stringify(body)
	});
	const data = await response.json().catch(() => null);
	assert(response.ok, path + ': ' + response.status);
	return data;
}
async function open(name, mobile = false, reduce = false) {
	const context = await browser.newContext({
		viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 900 },
		...(mobile ? { isMobile: true, hasTouch: true, deviceScaleFactor: 1 } : {}),
		reducedMotion: reduce ? 'reduce' : 'no-preference'
	});
	const tab = await context.newPage();
	tab.setDefaultTimeout(20000);
	tab.on('pageerror', error => { errors.push(error.message); console.error(error.message.slice(0, 200)); });
	tab.on('request', request => {
		const { pathname } = new URL(request.url());
		if (pathname.endsWith('.wav')) requests.push(pathname);
	});
	// Observe real native Web Audio starts and decoded sample data. Call through to the real device.
	await tab.addInitScript(() => {
		window.played = [];
		const play = AudioBufferSourceNode.prototype.start;
		AudioBufferSourceNode.prototype.start = function (...args) {
			const result = play.apply(this, args);
			const data = this.buffer?.getChannelData(0);
			if (data) window.played.push({
				duration: this.buffer.duration, rate: this.buffer.sampleRate, state: this.context.state,
				peak: data.reduce((max, v) => Math.max(max, Math.abs(v)), 0)
			});
			return result;
		};
	});
	await tab.goto(base);
	await tab.locator('input[autocomplete=username]').first().fill(name);
	await tab.locator('input[type=password]').first().fill(password);
	await tab.keyboard.press('Enter');
	await waitForAppShell(tab);
	try { await go(tab, 'postroom'); }
	catch (error) { await shot(tab, 'failure-open'); throw error; }
	await composer(tab).waitFor();
	return tab;
}

async function openStickers(tab) {
	const chat = tab.locator('.chat-container .composer');
	const toggle = chat.getByRole('button', { name: /add emoji/i }).first();
	if (await toggle.isVisible()) await toggle.click();
	else {
		await chat.getByRole('button', { name: /attach a file/i }).first().tap();
		await tab.getByText('Add emoji', { exact: true }).last().tap();
	}
	await picker(tab).getByRole('tab', { name: /stickers/i }).click();
	await picker(tab).locator('.emoji-btn').first().waitFor();
	// It grows to its full size as it opens. Until the very end every button is a hair smaller than it will be.
	await picker(tab).evaluate((node) => Promise.allSettled(document.getAnimations()
		.filter((one) => one.effect?.target?.contains(node) && Number.isFinite(one.effect.getComputedTiming().endTime))
		.map((one) => one.finished)));
}
function verifyBounds(box, viewport) {
	assert(box && box.x >= -1 && box.y >= -1 && box.x + box.width <= viewport.width + 1 &&
		box.y + box.height <= viewport.height + 1, JSON.stringify({ box, viewport }));
}

try {
	await vite?.listen();
	base = vite ? vite.resolvedUrls.local[0].replace(/\/$/, '') : server.origin;
	const register = username => api('/api/auth/register', null, { username, handle: username, password });
	const owner = await register('kit');
	await register('mira');
	const rooms = {};
	for (const [name, channel_type] of [['postroom', 'text'], ['postroom-tools', 'text'], ['fieldbook', 'wiki'], ['lounge', 'forum'], ['spoiled', 'text']]) {
		const made = await api('/api/channels', owner.accessToken, { name, channel_type, force_spoiler: name === 'spoiled' });
		rooms[name] = made.channelId ?? made.channel_id ?? made.id ?? made.channel?.id;
	}
	await api('/api/wiki/' + rooms.fieldbook + '/pages', owner.accessToken, { title: 'Travel notes', body: 'On the road', slug: '' });
	await api('/api/forum/' + rooms.lounge + '/threads', owner.accessToken, { title: 'Tea break', body: 'What happened today?' });
	const picture = await readFile(new URL('../static/stickers/parcel-pals/airmail.webp', import.meta.url));
	for (const [name, type] of [['fi', 'emoji'], ['joy', 'emoji'], ['maildrop', 'sticker']]) {
		const form = new FormData();
		for (const [key, value] of Object.entries({ name, displayName: name, category: 'Pilots', type })) form.append(key, value);
		form.append('file', new Blob([picture], { type: 'image/webp' }), name + '.webp');
		await api('/api/emoji/upload', owner.accessToken, form);
	}

	browser = await chromium.launch({ executablePath: process.env.WABI_BROWSER_EXECUTABLE || undefined });
	page = await open('kit');
	peer = await open('mira', false, true);
	await page.bringToFront();
	const field = composer(page);
	const choices = rows(page);
	for (const [query, label, inserted, key] of [
		['/h', '/help', '/help ', 'Tab'], ['#postroom', 'postroom', '#postroom ', 'Enter'],
		['@mi', 'mira', '@mira ', 'Enter'], [':pals_tea', ':sticker/pals_tea:', ':sticker/pals_tea: ', 'Enter'],
		[':sticker/mail', ':sticker/maildrop:', ':sticker/maildrop: ', 'Tab'], [':fi', ':fi:', ':fi: ', 'Tab'], [':custom/joy', ':custom/joy:', ':custom/joy: ', 'Enter']
	]) {
		await field.fill(query);
		await choices.first().waitFor();
		assert.equal(await choices.first().locator('.mention-label').innerText(), label);
		await field.press(key);
		assert.equal(await field.inputValue(), inserted);
	}
	await field.fill(':s');
	await choices.first().waitFor();
	const list = page.locator('.suggestions');
	const before = await field.getAttribute('aria-activedescendant');
	await field.press('ArrowUp');
	assert.equal(await field.getAttribute('aria-activedescendant'), await choices.last().getAttribute('id'));
	assert((await list.evaluate(node => node.scrollTop)) > 0);
	await field.press('ArrowDown');
	assert.equal(await field.getAttribute('aria-activedescendant'), before);
	await field.press('Escape');
	await list.waitFor({ state: 'hidden' });
	assert.equal(await field.inputValue(), ':s');
	assert.equal(await field.getAttribute('aria-activedescendant'), null);
	await field.fill('Look :jo');
	await choices.first().waitFor();
	await shot(page, '01-inline');
	await field.press('Enter');
	assert.equal(await field.inputValue(), 'Look 😂 ');
	ok('commands, channels, people, custom collisions, arrow wrapping, scrolling and Escape use the shared list');
	await field.fill('Look :joy: :fi: :custom/joy: :heart:');
	assert.equal(await field.inputValue(), 'Look 😂 :fi: :custom/joy: ❤️');
	await send(page);
	const received = peer.locator('.chat-container .markdown-content').filter({ hasText: 'Look 😂' }).last();
	await received.waitFor();
	assert.equal(await received.locator('img').count(), 2);
	// The still picture first: it takes the place of the moving one, also in the middle of a decode.
	await peer.waitForFunction(() => document.querySelectorAll('.chat-container img.emoji-inline[src^="data:image/png"]').length === 2);
	await received.locator('img').first().evaluate(image => image.decode());
	assert(await received.locator('img').first().evaluate(image => image.height <= parseFloat(getComputedStyle(image.parentElement).fontSize) * 1.5));
	await peer.emulateMedia({ reducedMotion: 'no-preference' });
	await peer.waitForFunction(() => document.querySelectorAll('.chat-container img.emoji-inline[src*="/uploads/"]').length === 2);
	await peer.emulateMedia({ reducedMotion: 'reduce' });
	await peer.waitForFunction(() => document.querySelectorAll('.chat-container img.emoji-inline[src^="data:image/png"]').length === 2);
	ok('a second account received small Unicode and custom emotes, and live reduced-motion changes pause and restore uploads');

	const draft = 'Keep this draft 🌱';
	await field.fill(draft);
	await openStickers(page);
	const panel = picker(page);
	await panel.getByRole('button', { name: /Parcel Pals/i, exact: false }).filter({ hasText: 'Parcel Pals' }).first().click();
	const cell = panel.locator('.emoji-cell').filter({ hasText: 'In hot water' });
	await cell.locator('.emoji-btn').hover();
	await cell.locator('img[src$="/tea.webp"]').waitFor();
	await cell.locator('.favorite-btn').click();
	await cell.locator('img[src$="/tea-still.webp"]').waitFor();
	await shot(page, '02-pack');
	const downloaded = page.waitForEvent('download');
	await panel.getByRole('button', { name: 'Download Parcel Pals' }).click();
	const download = await downloaded;
	await download.saveAs(shots + '/Parcel-Pals-v1.zip');
	const files = await JSZip.loadAsync(await readFile(await download.path()), { checkCRC32: true });
	const manifest = JSON.parse(await files.file('manifest.json').async('string'));
	assert.equal(manifest.items.length, 8);
	assert.equal(Object.keys(files.files).length, 20);
	assert.deepEqual(await files.file('audio/pals_tea.wav').async('nodebuffer'), await readFile(new URL('../static/stickers/parcel-pals/tea.wav', import.meta.url)));
	for (const item of manifest.items) {
		assert.equal(item.file, 'stickers/' + item.name + '.webp');
		const bytes = await files.file(item.file).async('nodebuffer');
		assert(bytes.length <= 2 * 1024 * 1024 && files.file(item.poster));
		assert.equal(bytes.toString('ascii', 8, 12), 'WEBP');
		if (item.sound) {
			const audio = await files.file(item.audio).async('nodebuffer');
			const pcm = audio.subarray(audio.indexOf('data') + 8);
			assert.equal(bytes.toString('ascii', bytes.length - pcm.length - 52, bytes.length - pcm.length - 48), 'WBS1');
			assert.deepEqual(bytes.subarray(-pcm.length), pcm);
		}
	}
	assert.equal(requests.length, 5); requests.length = 0;
	ok('the downloadable ZIP has a valid manifest, 8 stickers, 6 posters and 5 original tracks');
	await cell.locator('.emoji-btn').click();
	await panel.waitFor({ state: 'hidden' });
	assert.equal(await field.inputValue(), draft);
	const first = firstSticker(page), other = firstSticker(peer);
	await first.locator('img').waitFor();
	await other.waitFor();
	await page.waitForSelector('.sticker-player[data-playing=true]');
	await page.waitForSelector('.sticker-player[data-playing=false]');
	assert.equal(await other.getAttribute('data-playing'), 'false');
	assert.deepEqual(requests, []);
	assert.deepEqual(await page.evaluate(() => window.played), []);
	ok('a sticker reached the other account, preserved the draft, played once and respected reduced motion and default silence');

	await first.getByRole('button', { name: 'Replay sticker' }).click();
	const movie = first.locator('img.emoji-large');
	await page.waitForSelector('.sticker-player img[src^="blob:"]');
	const frame = () => movie.evaluate(async image => {
		await image.decode();
		const canvas = document.createElement('canvas');
		canvas.width = canvas.height = 96;
		const ctx = canvas.getContext('2d');
		ctx.drawImage(image, 0, 0, 96, 96);
		return [...ctx.getImageData(0, 0, 96, 96).data].filter((v, i) => i % 4 === 3 && v > 180).length;
	});
	const opaque = await frame();
	assert(opaque > 900 && opaque < 8000);
	const shotA = await movie.screenshot();
	await page.waitForTimeout(470);
	assert(!(await movie.screenshot()).equals(shotA));
	assert.equal(requests.length, 0);
	const old = await movie.getAttribute('src');
	await first.getByRole('button', { name: 'Replay with sound' }).click();
	await page.waitForFunction(() => window.played.length === 1);
	assert.notEqual(await movie.getAttribute('src'), old);
	const [played] = await page.evaluate(() => window.played);
	assert(played.state === 'running' && played.peak > 0.05 && played.peak < 1 && Math.abs(played.duration - 1.48) < .04);
	assert.deepEqual(requests, ['/stickers/parcel-pals/tea.wav']);
	await first.getByRole('button', { name: 'View sticker full screen' }).click();
	const dialog = page.locator('.sticker-popup[open]');
	await dialog.locator('img.wide').waitFor();
	assert((await dialog.locator('img.wide').boundingBox()).width > 450);
	await shot(page, '03-popup');
	await page.keyboard.press('Escape');
	await dialog.waitFor({ state: 'hidden' });
	assert(await first.getByRole('button', { name: 'View sticker full screen' }).evaluate(node => document.activeElement === node));
	ok('real frames changed, transparency was preserved, a decoded sound buffer played, and Escape restored focus');

	await openStickers(page);
	await panel.getByRole('button', { name: /favorites/i }).first().click();
	await cell.waitFor();
	await panel.getByRole('button', { name: /recent/i }).first().click();
	await cell.waitFor();
	await panel.getByRole('button', { name: /Parcel Pals/i }).filter({ hasText: 'Parcel Pals' }).click();
	await panel.getByRole('button', { name: 'Sticker playback' }).click();
	const soundOption = panel.getByLabel('Play sound on new stickers');
	const motionOption = panel.getByLabel('Reduce sticker and emote motion');
	await motionOption.check();
	assert(await soundOption.isDisabled());
	await panel.getByText('Use Replay to start an animation.').waitFor();
	await motionOption.uncheck();
	await soundOption.check();
	await panel.getByText(/For uploaded stickers/).waitFor();
	await shot(page, '03b-playback');
	ok('a personal motion setting disables automatic sound and explains manual playback');
	await panel.getByRole('button', { name: 'Done' }).click();
	const startsBeforeLoop = await page.evaluate(() => window.played.length);
	await panel.locator('.emoji-cell').filter({ hasText: 'On my way' }).locator('.emoji-btn').click();
	await page.waitForSelector('.sticker-player[data-motion-kind=loop][data-playing=true]');
	await page.waitForTimeout(2150);
	const loop = page.locator('.sticker-player[data-motion-kind=loop]').last();
	assert.equal(await loop.getAttribute('data-playing'), 'true');
	await loop.getByRole('button', { name: 'Stop animation' }).click();
	assert.equal(await loop.getAttribute('data-playing'), 'false');
	assert.equal(await page.evaluate(() => window.played.length), startsBeforeLoop + 1);
	assert.deepEqual(await peer.evaluate(() => window.played), []);
	await loop.getByRole('button', { name: 'View sticker full screen' }).click();
	await dialog.locator('img.wide').waitFor();
	await page.keyboard.press('Escape');
	await dialog.waitFor({ state: 'hidden' });
	assert.equal(await loop.getAttribute('data-playing'), 'false');
	ok('favorites and recents persist, loop audio plays only once after opting in, and Stop survives expansion');

	await page.route('**/stickers/parcel-pals/parcel.wav', route => route.abort());
	await field.fill(':sticker/pals_parcel:');
	await send(page);
	const parcel = page.locator('.sticker-player').filter({ has: page.locator('img[alt="Special delivery"]') }).last();
	await parcel.getByRole('button', { name: 'Replay with sound' }).click();
	await parcel.getByText('Sound unavailable. Try again.').waitFor();
	await parcel.locator('img[src^="blob:"]').waitFor();
	assert.equal(await parcel.getAttribute('data-playing'), 'true');
	await page.unroute('**/stickers/parcel-pals/parcel.wav');
	ok('a missing audio file leaves the animation playable and shows a retry hint');

	await go(page, 'spoiled');
	await page.getByPlaceholder(/Message #spoiled/i).waitFor();
	await field.fill(':sticker/pals_cheers:');
	const startsBeforeSpoiler = await page.evaluate(() => window.played.length);
	await send(page);
	const cover = page.locator('.sticker-cover.spoiler');
	await cover.waitFor();
	assert.equal(await page.locator('.sticker-player:has(.sticker-cover) img').count(), 0);
	assert.equal(await page.locator('img[alt="We did it"]').count(), 0);
	assert(!requests.includes('/stickers/parcel-pals/cheers.wav'));
	assert.equal(await page.evaluate(() => window.played.length), startsBeforeSpoiler);
	await cover.click();
	await page.locator('.sticker-player img[alt="We did it"]').waitFor();
	await page.waitForFunction(before => window.played.length === before + 1, startsBeforeSpoiler);
	const beforeReturning = requests.slice();
	await go(page, 'postroom');
	await parcel.locator('img').waitFor();
	await page.waitForFunction(() => [...document.querySelectorAll('.sticker-player img')].some(img =>
		img.alt === 'Special delivery' && img.complete));
	assert.deepEqual(requests, beforeReturning, 'returning to a room must not start a second sound request');
	ok('a spoiler channel keeps pictures and cues hidden until reveal, and a room change does not replay audio');

	await openStickers(page);
	await panel.getByRole('button', { name: 'Sticker playback' }).click();
	await panel.getByLabel('Play sound on new stickers').uncheck();
	await panel.getByLabel('Play animations automatically').uncheck();
	await panel.getByRole('button', { name: 'Done' }).click();
	await panel.getByRole('button', { name: 'Close', exact: true }).first().click();
	await field.fill(':maildrop:');
	await send(page);
	const upload = page.locator('.sticker-player[data-motion-kind=upload]').last();
	await upload.waitFor();
	assert.equal(await upload.getAttribute('data-playing'), 'false');
	await upload.getByRole('button', { name: 'Replay sticker' }).click();
	await page.waitForSelector('.sticker-player[data-motion-kind=upload][data-playing=true]');
	await page.reload();
	await waitForAppShell(page);
	await go(page, 'postroom');
	await upload.waitFor();
	assert.equal(await upload.getAttribute('data-playing'), 'false');
	await openStickers(page);
	await panel.getByRole('button', { name: /favorites/i }).first().click();
	await cell.waitFor();
	await panel.getByRole('button', { name: 'Close', exact: true }).first().click();
	ok('an uploaded animated WebP replays on demand and the saved message, favorites and autoplay preference survive reload');

	await page.getByRole('button', { name: /Search messages in #postroom/i }).first().click();
	const search = page.locator('.stage-search input').first();
	await search.fill('by:k');
	await choices.first().waitFor();
	assert.equal(await choices.first().innerText(), 'by:kit');
	await search.press('Tab');
	assert.equal(await search.inputValue(), 'by:kit ');
	await search.pressSequentially('has:i');
	await choices.first().waitFor();
	await search.press('Enter');
	assert.equal(await search.inputValue(), 'by:kit has:image ');
	await search.press('Escape');
	await search.press('Escape');
	await field.fill('An editable message');
	await send(page);
	await peer.getByText('An editable message', { exact: true }).last().waitFor();
	await field.press('ArrowUp');
	await field.fill('Edited :skul');
	await choices.first().waitFor();
	await field.press('Enter');
	assert.equal(await field.inputValue(), 'Edited 💀 ');
	await field.press('Enter');
	await peer.getByText('Edited 💀', { exact: true }).last().waitFor();
	ok('author and media search suggestions insert valid filters, and editing reaches a second client');

	const row = page.locator('.chat-container [data-message-id]').filter({ hasText: 'Edited 💀' }).last();
	await row.hover();
	await row.getByRole('button', { name: 'Add reaction', exact: true }).click();
	const reactions = page.locator('.reaction-picker-anchor .emoji-picker');
	await reactions.waitFor();
	assert.equal(await reactions.getByRole('tab').count(), 0);
	const reactionInput = reactions.locator('input[type=search]').first();
	await reactionInput.fill('joy');
	assert.match(await reactions.locator('.emoji-btn').first().getAttribute('title'), /tears of joy/i);
	await reactionInput.press('Enter');
	await reactions.waitFor({ state: 'hidden' });
	const theirRow = peer.locator('.chat-container [data-message-id]').filter({ hasText: 'Edited 💀' }).last();
	await theirRow.locator('.reaction-btn').filter({ hasText: '😂' }).waitFor();
	assert.equal(await theirRow.locator('.reaction-count').innerText(), '1');
	await row.locator('.reaction-btn').click();
	await theirRow.locator('.reaction-btn').waitFor({ state: 'hidden' });
	ok('reaction search prefers the exact standard name, excludes sticker and GIF tabs and toggles on both clients');

	await row.hover();
	await row.getByRole('button', { name: 'Edit message', exact: true }).click();
	const inlineEdit = page.locator('.chat-container').getByRole('textbox', { name: 'Edit message', exact: true });
	await inlineEdit.fill('Updated :he');
	await choices.first().waitFor();
	await inlineEdit.pressSequentially('art');
	await inlineEdit.press('Tab');
	assert.equal(await inlineEdit.inputValue(), 'Updated ❤️ ');
	assert.equal(await page.locator('.message:has(.edit-textarea) .message-actions').count(), 0, 'no buttons over a message while it is changed');
	const changed = await page.locator('.message:has(.edit-textarea)').boundingBox();
	await page.mouse.move(changed.x + changed.width / 2, changed.y + changed.height - 8);
	await inlineEdit.press('Enter');
	await peer.getByText('Updated ❤️', { exact: true }).last().waitFor();
	const under = page.locator('.message:hover', { hasText: 'Updated ❤️' }).locator('.message-actions');
	await under.waitFor();
	assert.notEqual(await under.evaluate((tools) => tools.style.getPropertyValue('--tool-x')), '', 'the buttons that come back look for their place, though the mouse never left');
	ok('the in-row edit form accepts a suggestion and sends only on the following Enter');

	await go(page, 'lounge');
	await page.getByText('Tea break', { exact: true }).first().click();
	await page.locator('.forum-reply-open').click();
	const post = page.locator('.forum-composer-textarea');
	await post.fill('Reply :he');
	await choices.first().waitFor();
	await post.pressSequentially('art');
	await post.press('Tab');
	assert.equal(await post.inputValue(), 'Reply ❤️ ');
	await post.pressSequentially('@mi');
	await choices.first().click();
	assert.equal(await post.inputValue(), 'Reply ❤️ @mira ');
	await page.locator('.forum-post-btn').click();
	await page.getByText('Reply ❤️ @mira', { exact: true }).last().waitFor();
	ok('forum composition uses the same keyboard and pointer choices');

	await go(page, 'fieldbook');
	await page.getByRole('button', { name: 'Edit page', exact: true }).click();
	const wiki = page.getByRole('textbox', { name: 'Page text', exact: true });
	await wiki.click();
	await wiki.press('Control+End');
	await wiki.pressSequentially(' :sob', { delay: 65 });
	await choices.first().waitFor();
	await shot(page, '04-wiki');
	await wiki.press('Tab');
	assert.match(await wiki.innerText(), /On the road 😭/);
	await wiki.press('Control+z');
	assert(!(await wiki.innerText()).includes('😭'));
	ok('wiki suggestions edit through CodeMirror, including undo');

	await page.context().close();
	page = null;
	await peer.context().close();
	peer = null;
	phone = await open('kit', true);
	const mobileInput = composer(phone);
	await mobileInput.fill('Hello :jo');
	const mobileChoices = rows(phone);
	await mobileChoices.first().waitFor();
	verifyBounds(await phone.locator('.suggestions').boundingBox(), phone.viewportSize());
	assert((await mobileChoices.first().boundingBox()).height >= 44);
	await shot(phone, '05-mobile-completion');
	await mobileChoices.first().tap();
	assert.equal(await mobileInput.inputValue(), 'Hello 😂 ');
	await openStickers(phone);
	const mobilePicker = picker(phone);
	verifyBounds(await mobilePicker.boundingBox(), phone.viewportSize());
	await shot(phone, '06-mobile-pack');
	await mobilePicker.locator('.emoji-cell').filter({ hasText: 'Sending love' }).locator('.emoji-btn').tap();
	const still = phone.locator('.sticker-player[data-motion-kind=still]').last();
	await still.locator('img').waitFor();
	await still.getByRole('button', { name: 'View sticker full screen' }).tap();
	await phone.locator('.sticker-popup[open] img.wide').waitFor();
	verifyBounds(await phone.locator('.sticker-popup[open]').boundingBox(), phone.viewportSize());
	await shot(phone, '07-mobile-popup');
	await phone.locator('.sticker-popup[open]').getByRole('button', { name: 'Close' }).tap();
	assert.equal(await mobileInput.inputValue(), 'Hello 😂 ');
	ok('390px touch selection, static sticker send, full-screen popup and dismissal preserve the draft');

	await phone.setViewportSize({ width: 320, height: 568 });
	await api('/api/user/theme', owner.accessToken, { theme_id: 'light' });
	await phone.reload();
	await waitForAppShell(phone);
	await go(phone, 'postroom');
	await phone.waitForFunction(() => document.documentElement.dataset.theme === 'light');
	await openStickers(phone);
	verifyBounds(await mobilePicker.boundingBox(), phone.viewportSize());
	/** The buttons in the head that are too small or partly covered, and by what. */
	const cramped = () => mobilePicker.locator('.picker-head button:visible').evaluateAll(buttons => buttons.flatMap(button => {
		const rect = button.getBoundingClientRect();
		const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
		// Test the middle of all four edges, clear of the rounded corners.
		const over = [[x, rect.top + 2], [x, rect.bottom - 2], [rect.left + 2, y], [rect.right - 2, y]]
			.map(([left, top]) => document.elementFromPoint(left, top)).filter(found => !button.contains(found));
		if (rect.width >= 44 && rect.height >= 44 && !over.length) return [];
		return [`${button.ariaLabel || button.textContent.trim()}: ${rect.width} x ${rect.height} at ${rect.left}, ${rect.top}, under ${over.map(found => found?.outerHTML.slice(0, 160)).join(' | ') || 'nothing'}`];
	}));
	assert.deepEqual(await cramped(), [], 'all tab and playback controls have a full touch target');
	await shot(phone, '08-small-pack');
	const collections = mobilePicker.locator('.compact-collections select').first();
	await collections.selectOption('recent');
	await mobilePicker.locator('.emoji-cell').filter({ hasText: 'Sending love' }).waitFor();
	await collections.selectOption('pack');
	await mobilePicker.getByRole('tab', { name: /emoji/i }).tap();
	// More groups than fit: one is cut at the edge, and the one you are in is always in sight.
	const groupRow = () => mobilePicker.locator('.section-jumps').evaluate(row => {
		const edge = row.getBoundingClientRect(), now = row.querySelector('[aria-pressed=true]')?.getBoundingClientRect();
		return {
			more: row.scrollWidth > row.clientWidth + 1,
			cut: [...row.children].some(button => { const at = button.getBoundingClientRect(); return at.left < edge.right - at.width / 4 && at.right > edge.right + at.width / 4; }),
			here: Boolean(now && now.left >= edge.left - 1 && now.right <= edge.right + 1)
		};
	});
	assert.deepEqual(await groupRow(), { more: true, cut: true, here: true });
	await mobilePicker.locator('[data-jump=flags]').tap();
	await mobilePicker.locator('[data-section=flags]').waitFor();
	await phone.waitForFunction(() => document.querySelector('.emoji-picker [data-jump=flags]')?.getAttribute('aria-pressed') === 'true');
	assert.equal((await groupRow()).here, true);
	verifyBounds(await mobilePicker.boundingBox(), phone.viewportSize());
	await shot(phone, '09-small-flags');
	const editStar = mobilePicker.getByRole('button', { name: 'Edit favorites' });
	assert((await editStar.boundingBox()).width >= 44);
	const phoneQuery = mobilePicker.locator('input[type=search]');
	await phoneQuery.fill('waving hand');
	const wave = mobilePicker.locator('.emoji-cell').first();
	assert.match(await wave.locator('.emoji-btn').getAttribute('title'), /^waving hand/i);
	await wave.locator('.tones-btn').waitFor();
	const middle = await wave.boundingBox();
	assert.equal(await phone.evaluate(([x, y]) => document.elementFromPoint(x, y)?.closest('button')?.className.includes('emoji-btn'),
		[middle.x + middle.width / 2 + 1, middle.y + middle.height / 2 + 1]), true, 'a tap in the middle of a hand takes the hand, not its skin tones');
	await wave.locator('.tones-btn').tap();
	await mobilePicker.locator('.emoji-cell.tone').first().waitFor();
	await phoneQuery.fill('');
	await editStar.tap();
	await phoneQuery.fill('joy');
	const result = mobilePicker.locator('.emoji-btn').first();
	assert.match(await result.getAttribute('title'), /tears of joy/i);
	await result.tap();
	assert.equal(await result.getAttribute('aria-pressed'), 'true');
	await editStar.tap();
	assert(await mobilePicker.isVisible());
	await result.tap();
	await mobilePicker.waitFor({ state: 'hidden' });
	assert((await mobileInput.inputValue()).includes('😂'));
	ok('320px light theme supports group jumps, tapping a full tile to favorite, and inserting an emoji');
	await phone.setViewportSize({ width: 568, height: 320 });
	await openStickers(phone);
	verifyBounds(await mobilePicker.boundingBox(), phone.viewportSize());
	assert.deepEqual(await cramped(), [], 'the landscape header is clear of the application shell');
	assert((await mobilePicker.locator('.emoji-grid').boundingBox()).height >= 100);
	await shot(phone, '10-landscape');
	await mobilePicker.getByRole('button', { name: 'Close', exact: true }).tap();
	ok('a 568×320 touch viewport keeps the controls and sticker grid on screen');
	assert.deepEqual(errors, []);
	await writeFile(shots + '/report.json', JSON.stringify({ build: vite ? "development" : "static", checks, played, opaque, errors }, null, 2));
	console.log(JSON.stringify({ shots }));
} catch (error) {
	console.log(JSON.stringify({ shots, errors }));
	for (const [name, tab] of Object.entries({ page, peer, phone })) {
		if (tab && !tab.isClosed()) await shot(tab, 'failure-' + name).catch(() => {});
	}
	throw error;
} finally {
	await browser?.close();
	await vite?.close();
	await server.stop();
}
