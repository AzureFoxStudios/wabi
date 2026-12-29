// An AI that staff picked posts in an announcement channel, with two pictures, and a member sees it:
// the real app in a real browser, a real (disposable) server and a small MCP client that signs in the
// way an AI app does.
//
//   node scripts/announcement-ai-browser-smoke.mjs
//
// It starts an empty server of its own (disposable-server.mjs). WABI_E2E_URL names another one, which
// must be empty too: this makes its owner account. Never point it at a server in use.
// WABI_E2E_SHOTS names the folder the pictures go into.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { chromium } from 'playwright';
import { AiAppClient } from './ai-app-client.mjs';
import { emptyServer } from './disposable-server.mjs';
import { resizeWindow, waitForAppShell } from './smoke-shell.mjs';

const shots = await mkdtemp(`${process.env.WABI_E2E_SHOTS ?? tmpdir()}/wabi-announcement-ai-shots-`);
const server = await emptyServer();
const base = server.origin;
const passed = [];
const ok = (what) => { passed.push(what); console.log(`ok  ${what}`); };
async function api(path, token, body, method = body ? 'POST' : 'GET', headers = {}) {
	const response = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) });
	const data = await response.json().catch(() => null);
	assert(response.ok, `${path}: ${response.status} ${JSON.stringify(data)}`);
	return data;
}
assert.equal((await api('/api/setup/status')).setupRequired, true, 'this server already has an owner; use an empty one');
const password = randomUUID();
const register = (name) => api('/api/auth/register', null, { username: name, handle: name, password });
const owner = await register('gardener'), member = await register('neighbour');
for (const { accessToken } of [owner, member]) await api('/api/server-center/reception/complete', accessToken, {});
const room = {};
for (const [name, channel_type] of [['garden-news', 'announcement'], ['shed-news', 'announcement'], ['porch', 'text']]) {
	const made = await api('/api/channels', owner.accessToken, { name, channel_type });
	room[name] = made.channelId ?? made.channel_id ?? made.id ?? made.channel?.id;
	await api(`/api/channels/${room[name]}/join`, member.accessToken, {});
}

const browser = await chromium.launch({ headless: process.env.WABI_E2E_HEADFUL !== '1', executablePath: process.env.WABI_BROWSER_EXECUTABLE || undefined });
const errors = [];
const wide = { width: 1440, height: 900 }, phone = { width: 390, height: 844 };
async function open(viewport) {
	const page = await (await browser.newContext({ viewport, deviceScaleFactor: 2 })).newPage();
	page.setDefaultTimeout(15000);
	page.on('pageerror', (error) => errors.push(error.message));
	return page;
}
async function signIn(name) {
	const page = await open(wide);
	await page.goto(base);
	await page.locator('input[autocomplete="username"]').first().fill(name);
	await page.locator('input[type="password"]').first().fill(password);
	await page.keyboard.press('Enter');
	await waitForAppShell(page);
	return page;
}
const noSideways = async (page, where) => assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `${where} runs off the side`);

/** The owner's own AI app, signed in to a connection that covers the whole server. */
async function connect() {
	const proof = { 'X-Stepup-Token': (await api('/api/auth/stepup', owner.accessToken, { password })).stepupToken };
	const invite = await api('/api/ai-connections/server', owner.accessToken, { app: 'claude', origin: base }, 'POST', proof);
	for (const channelId of Object.values(room)) await api('/api/bot/channel-access', owner.accessToken, { botUserId: invite.botUserId, channelId, allow: true }, 'POST', proof);
	const client = new AiAppClient(invite.url), page = await open({ width: 900, height: 900 });
	const start = await client.start();
	await page.route(`${client.back}*`, (route) => route.fulfill({ body: 'back' }));
	await page.goto(start);
	await page.locator('#ai-name').fill('gardener');
	await page.locator('#ai-password').fill(password);
	await page.getByRole('button', { name: 'Sign in' }).click();
	await page.getByRole('button', { name: 'Allow', exact: true }).click();
	await page.waitForURL(/45997\/callback\?code=/);
	await client.finish(page.url());
	await page.context().close();
	return client;
}
/** A real picture with something on it to recognise. */
async function picture(words, color, width, height) {
	const page = await (await browser.newContext({ viewport: { width, height } })).newPage();
	await page.setContent(`<body style="margin:0;display:grid;place-items:center;height:100vh;background:${color};color:#fff;font:600 ${Math.round(height / 7)}px sans-serif">${words}`);
	const bytes = await page.screenshot();
	await page.context().close();
	return bytes;
}
/** What the tool's description tells an AI to do: ask for a place, then send the bytes in parts. */
async function upload(client, roomId, fileName, bytes) {
	const place = await client.tool('prepare_chat_picture', { roomId, fileName, fileSize: bytes.length, mimeType: 'image/png' });
	if (place.refused) return place;
	for (let sent = 0; sent < bytes.length;) {
		const response = await fetch(`${place.chunkUrl}${sent}`, { method: 'PUT', headers: { 'x-upload-token': place.uploadToken, 'content-type': 'application/octet-stream' }, body: bytes.subarray(sent, sent + place.chunkBytes) });
		const answer = await response.json();
		assert(response.ok, JSON.stringify(answer));
		assert(answer.uploadedBytes > sent, JSON.stringify(answer));
		sent = answer.uploadedBytes;
	}
	return { uploadId: place.uploadId, uploadToken: place.uploadToken };
}

let ownerPage, memberPage;
try {
	const claude = await connect();
	const news = room['garden-news'], text = 'The new shed is up.\n\nTwo pictures: the front and the shelves.';
	const early = await claude.tool('post_in_chat', { roomId: news, text });
	assert(early.refused, 'an AI nobody picked posted');
	assert((await upload(claude, news, 'shed-front.png', Buffer.alloc(100))).refused, 'an AI nobody picked prepared a picture');
	ok(`before anybody picks it, the AI is refused: ${early.refused}`);

	// ---- The owner picks it, in the channel's settings ----------------------------------------
	ownerPage = await signIn('gardener');
	const dialog = ownerPage.locator('.channel-settings');
	const openSettings = async (channelId) => {
		await ownerPage.evaluate((channelId) => window.dispatchEvent(new CustomEvent('wabi:channel-settings', { detail: { channelId } })), channelId);
		await dialog.waitFor();
		await dialog.getByRole('tab').nth(1).click();
	};
	const row = dialog.locator('.w-srow', { hasText: 'AI that can post here' });
	await openSettings(room.porch);
	await dialog.locator('.w-srow').first().waitFor();
	assert.equal(await row.count(), 0, 'the row is only for announcement channels');
	await ownerPage.keyboard.press('Escape');
	await dialog.waitFor({ state: 'detached' });

	await openSettings(news);
	await row.waitFor();
	const pick = dialog.locator('.pick', { hasText: 'No AI posts here' }), find = dialog.getByPlaceholder("Type an AI's name");
	await pick.waitFor();
	await row.scrollIntoViewIfNeeded();
	await ownerPage.screenshot({ path: `${shots}/1-nobody-picked.png` });
	await find.fill('cla');
	await dialog.getByRole('option', { name: /claude/ }).waitFor();
	await ownerPage.waitForTimeout(400); // the list fades in
	await ownerPage.screenshot({ path: `${shots}/2-type-a-name.png` });
	await dialog.getByRole('option', { name: /claude/ }).click();
	await dialog.locator('.pick-chip', { hasText: 'claude' }).waitFor();
	await ownerPage.keyboard.press('Tab');
	await ownerPage.screenshot({ path: `${shots}/3-picked.png` });
	await dialog.locator('button[type="submit"], button[form]').last().click();
	await dialog.waitFor({ state: 'detached' });
	ok('the owner types a name in the channel settings, clicks it and saves');

	// ---- The AI posts, while a member looks at the channel ---------------------------------------
	memberPage = await signIn('neighbour');
	await memberPage.getByRole('button', { name: /garden-news/ }).first().click();
	await memberPage.getByText('Only moderators and above post in this announcement channel.', { exact: false }).waitFor();
	const pictures = [];
	for (const [name, words, color, width, height] of [['shed-front.png', 'Shed, front', '#2f6f5e', 1200, 750], ['shed-shelves.png', 'Shelves', '#7a4a2b', 1000, 750]]) {
		const place = await upload(claude, news, name, await picture(words, color, width, height));
		assert(!place.refused, place.refused);
		pictures.push(place);
	}
	const posted = await claude.tool('post_in_chat', { roomId: news, text, pictures });
	assert(posted.messageId, JSON.stringify(posted));

	const message = memberPage.locator('.message', { hasText: 'The new shed is up.' }).first();
	const seen = async (where) => {
		await message.waitFor();
		await memberPage.waitForFunction(() => [...document.querySelectorAll('.message article.post img')].filter((image) => image.complete && image.naturalWidth > 0).length === 2);
		assert.deepEqual(await message.locator('article.post img').evaluateAll((all) => all.map((image) => [image.closest('button').classList[0], image.alt])), [['cover', 'shed front'], ['tile', 'shed shelves']], where);
		assert.match(await message.locator('.w-role').first().innerText(), /^bot$/i, `${where}: not marked`);
		assert.equal(await message.locator('.ai-whose bdi').innerText(), 'server AI', where); // the words the settings promise
		await noSideways(memberPage, where);
	};
	await seen('live, wide');
	await memberPage.screenshot({ path: `${shots}/4-member-wide.png` });
	await memberPage.reload();
	await waitForAppShell(memberPage);
	if (!(await message.isVisible())) await memberPage.getByRole('button', { name: /garden-news/ }).first().click();
	await seen('after a reload, wide');
	await resizeWindow(memberPage, phone);
	await seen('phone');
	await message.scrollIntoViewIfNeeded();
	await memberPage.waitForTimeout(800); // the start screen fades out
	await memberPage.screenshot({ path: `${shots}/5-member-phone.png` });
	ok('a member sees the post at once, marked as an AI, with both pictures: wide, after a reload and on a phone');

	// ---- A longer post: a card in the channel, the whole of it in the Reader ----------------------
	const update = ['# Six new themes', '33 changes', '- **Profile pages**: Up to 12 blocks, any theme.\n- **Uploads get color**: Five animations.',
		'## New', '- **Chat**: Tables. Paste cells and they become one.\n- **Chat**: `/mute` and more. <img src=x onerror="window.postXss = 1">\n- **Forum**: Labels on threads.\n' + Array.from({ length: 12 }, (_, i) => `- **Room ${i + 1}**: Something that changed in this room, in a line or two of plain words.`).join('\n'),
		'## Fixed', '- **Connection**: It reconnects by itself.\n- **Gallery**: The list stays where it was.'].join('\n\n');
	const updatePictures = [];
	for (const [name, words, color, width, height] of [['cover.png', 'Six themes', '#3a2b52', 1600, 1000], ['profile-pages.png', 'Profile', '#7a4a2b', 1000, 750], ['uploads-get-color.png', 'Uploads', '#2f6f5e', 1000, 750]]) updatePictures.push(await upload(claude, news, name, await picture(words, color, width, height)));
	await resizeWindow(memberPage, wide);
	const said = await claude.tool('post_in_chat', { roomId: news, text: update, pictures: updatePictures });
	assert(said.messageId, JSON.stringify(said));
	const card = memberPage.locator('article.post', { hasText: 'Six new themes' });
	await card.waitFor();
	assert.equal(await card.locator('h3').innerText(), 'Six new themes');
	assert.deepEqual(await card.locator('.tiles strong').allInnerTexts(), ['Profile pages', 'Uploads get color']);
	assert.deepEqual((await card.locator('.parts span').allInnerTexts()).map((words) => words.replace(/\s+/g, ' ')), ['New 15', 'Fixed 2']);
	const loaded = (within) => memberPage.waitForFunction((within) => [...document.querySelectorAll(`${within} img`)].filter((image) => image.complete && image.naturalWidth > 0).length === 3, within);
	await card.scrollIntoViewIfNeeded();
	await card.getByRole('button', { name: /Read it all/ }).scrollIntoViewIfNeeded();
	await memberPage.evaluate(() => { for (const image of document.querySelectorAll('article.post img')) image.loading = 'eager'; });
	await memberPage.waitForTimeout(500);
	await memberPage.screenshot({ path: `${shots}/5a-card-wide.png` });
	await card.getByRole('button', { name: /Read it all/ }).click();

	const reader = memberPage.locator('.reader-post');
	await reader.locator('h1', { hasText: 'Six new themes' }).waitFor();
	await loaded('.reader-post');
	assert.match(await reader.locator('.reader-document-meta').innerText(), /^claude/);
	assert.equal(await memberPage.locator('.reader-document-bar').count(), 0, 'the bar for editing waits behind the pencil');
	assert.deepEqual(await reader.locator('h2').evaluateAll((all) => all.map((one) => [one.textContent, one.dataset.count])), [['New', '15'], ['Fixed', '2']]);
	assert.equal(await reader.locator('.post-rows dt', { hasText: /^Chat$/ }).count(), 1);
	assert.equal(await reader.locator('.post-rows code').first().innerText(), '/mute');
	assert.equal(await memberPage.evaluate(() => window.postXss), undefined);
	const color = (selector) => memberPage.evaluate((selector) => getComputedStyle(document.querySelector(selector)).color, selector);
	assert.equal(await reader.getAttribute('data-reader-theme'), 'wabi');
	assert.equal(await color('.reader-post h1'), await memberPage.evaluate(() => { const probe = document.body.appendChild(document.createElement('i')); probe.style.color = 'var(--w-text)'; const { color } = getComputedStyle(probe); probe.remove(); return color; }), 'the page has the theme\'s own ink');
	await noSideways(memberPage, 'the Reader');
	await memberPage.screenshot({ path: `${shots}/5b-reader-wide.png` });
	await reader.locator('.post-story button').first().click();
	await memberPage.locator('.reader-lightbox[open] img[src*="profile"], .reader-lightbox[open] img[alt="profile pages"]').waitFor();
	await memberPage.keyboard.press('Escape');
	await memberPage.locator('.reader-lightbox[open]').waitFor({ state: 'detached' });
	await reader.getByRole('button', { name: 'Cycle reader theme' }).click();
	assert.equal(await reader.getAttribute('data-reader-theme'), 'paper');
	for (let more = 0; more < 3; more++) await reader.getByRole('button', { name: 'Cycle reader theme' }).click();
	assert.equal(await reader.getAttribute('data-reader-theme'), 'wabi');
	await memberPage.setViewportSize({ width: 1900, height: 1000 });
	const margin = reader.locator('.post-margin');
	await margin.waitFor();
	assert.deepEqual((await margin.locator('button').allInnerTexts()).map((words) => words.replace(/\s+/g, ' ')), ['New 15', 'Fixed 2']);
	await margin.getByRole('button', { name: /Fixed/ }).click();
	await memberPage.waitForTimeout(500);
	assert(await margin.isVisible() && await reader.locator('h2', { hasText: 'Fixed' }).isVisible(), 'the sections stay beside the text');
	await memberPage.screenshot({ path: `${shots}/5c-reader-sections.png` });
	await reader.getByRole('button', { name: 'Edit, suggest or comment' }).click();
	await memberPage.locator('.reader-document-bar').getByRole('button', { name: 'Edit', exact: true }).waitFor();
	await resizeWindow(memberPage, phone);
	await reader.locator('.reader-viewport').evaluate((view) => view.scrollTo(0, 0));
	await memberPage.waitForTimeout(500);
	assert.equal(await margin.isVisible(), false);
	await noSideways(memberPage, 'the Reader on a phone');
	await memberPage.screenshot({ path: `${shots}/5d-reader-phone.png` });
	await reader.getByRole('button', { name: '#garden-news' }).click();
	await card.waitFor();
	await noSideways(memberPage, 'the card on a phone');
	await memberPage.waitForTimeout(700);
	await memberPage.screenshot({ path: `${shots}/5e-card-phone.png` });
	ok('a longer post is a card with its pictures; the Reader shows all of it in the colours of the theme and leads back');

	// ---- Only there, and nothing besides posting --------------------------------------------------
	for (const [name, id] of Object.entries(room).filter(([name]) => name !== 'garden-news')) assert((await claude.tool('post_in_chat', { roomId: id, text })).refused, `it posted in ${name}`);
	assert((await claude.tool('post_in_chat', { roomId: news, text, pictures })).refused, 'the same pictures went out twice');
	ok('the other announcement channel and the normal room still refuse it');

	// ---- The same settings on a phone, in every language -------------------------------------------
	await resizeWindow(ownerPage, phone);
	for (const code of ['es', 'th', 'en']) {
		await ownerPage.evaluate((code) => localStorage.setItem('wabi_locale', code), code);
		await ownerPage.reload();
		await waitForAppShell(ownerPage);
		await openSettings(news);
		const chip = dialog.locator('.pick-chip', { hasText: 'claude' });
		await chip.waitFor();
		await chip.scrollIntoViewIfNeeded();
		assert.doesNotMatch(await dialog.innerText(), /announce_ai\.|common\./);
		await noSideways(ownerPage, `the settings in ${code}`);
		await ownerPage.screenshot({ path: `${shots}/6-settings-phone-${code}.png` });
	}
	ok('the settings fit a phone in English, Spanish and Thai');

	// ---- Taken off again -----------------------------------------------------------------------------
	await resizeWindow(ownerPage, wide);
	await dialog.locator('.pick-chip', { hasText: 'claude' }).click();
	await dialog.getByText('No AI posts here').waitFor();
	await dialog.locator('button[type="submit"], button[form]').last().click();
	await dialog.waitFor({ state: 'detached' });
	assert((await claude.tool('post_in_chat', { roomId: news, text })).refused, 'it still posts after it was taken off');
	assert(await message.isVisible(), 'the post is gone');
	ok('taken off the list, the AI is refused at once and its post stays');
	assert.deepEqual(errors, []);
	console.log(`${passed.length} checks passed. Pictures: ${shots}`);
} catch (error) {
	for (const [name, page] of Object.entries({ ownerPage, memberPage })) await page?.screenshot({ path: `${shots}/failed-${name}.png` }).catch(() => {});
	console.error(`Pictures: ${shots}`);
	throw error;
} finally {
	await browser.close();
	await server.stop();
}
