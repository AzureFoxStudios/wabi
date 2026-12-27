// Typing ^ in chat and in a forum post: the menu, wiki pages, threads and project files from rooms
// nobody opened yet, and the links they become, opened by somebody else.
//
//   node scripts/reference-suggestions-browser-smoke.mjs
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { chromium } from 'playwright';
import { createServer } from './browser-check-setup.mjs';
import { emptyServer } from './disposable-server.mjs';
import { waitForAppShell } from './smoke-shell.mjs';

const shots = await mkdtemp(`${process.env.WABI_E2E_SHOTS ?? tmpdir()}/wabi-reference-shots-`);
// WABI_SMOKE_LORE names the lore program; without it project files are left out.
const loreData = await mkdtemp(`${tmpdir()}/wabi-reference-lore-`);
const server = await emptyServer({ env: process.env.WABI_SMOKE_LORE ? { HOME: loreData, WABI_LORE_ENABLED: 'true', WABI_LORE_MODE: 'embedded', WABI_LORE_BINARY_PATH: process.env.WABI_SMOKE_LORE, WABI_LORE_DATA_DIR: `${loreData}/data` } : {} });
const proxy = Object.fromEntries(['/api', '/socket.io', '/uploads', '/health', '/readyz'].map((path) => [path, { target: server.origin, ws: path === '/socket.io' }]));
// node_modules may be a link to another checkout's.
const vite = await createServer({ server: { host: '127.0.0.1', port: 0, proxy, fs: { allow: ['..', await realpath('node_modules')] } } });
await vite.listen();
const base = vite.resolvedUrls.local[0].replace(/\/$/, '');
const ok = (what) => console.log(`ok  ${what}`);
async function api(path, token, body, method = 'POST') {
	const response = await fetch(server.origin + path, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: typeof body === 'string' || body instanceof Uint8Array ? body : JSON.stringify(body) });
	const data = await response.json().catch(() => null);
	assert(response.ok, `${path}: ${response.status} ${JSON.stringify(data)}`);
	return data;
}
const password = randomUUID();
const register = (name) => api('/api/auth/register', null, { username: name, handle: name, password });
const owner = await register('gardener'), reader = await register('mira');
const rooms = {};
for (const [name, channel_type] of [['garden', 'text'], ['manual', 'wiki'], ['talk', 'forum'], ['app', 'lore'], ['hidden', 'wiki']]) {
	const made = await api('/api/channels', owner.accessToken, { name, channel_type });
	rooms[name] = made.channelId ?? made.channel_id ?? made.id ?? made.channel?.id;
}
for (const [room, title] of [['manual', 'Watering guide'], ['manual', 'คู่มือ'], ['hidden', 'Watering secrets']]) await api(`/api/wiki/${rooms[room]}/pages`, owner.accessToken, { title, body: `# ${title}`, slug: '' });
await api(`/api/forum/${rooms.talk}/threads`, owner.accessToken, { title: 'Watering questions', body: 'How often?' });
const project = Number.parseInt(rooms.app.slice(3), 16);
await api(`/api/server-center/channel-gates/${rooms.hidden}`, owner.accessToken, { minRole: 'admin' }, 'PUT');
let lore = Boolean(process.env.WABI_SMOKE_LORE);
if (lore) {
	await api('/api/addons/lore/repos', owner.accessToken, { channelId: project, repoName: 'app' });
	for (const path of ['src/water.ts', 'docs/My plan (old).md']) await api(`/api/addons/lore/repos/${project}/files/${encodeURIComponent(path)}`, owner.accessToken, 'one\ntwo\nthree\n', 'PUT');
	if (process.env.WABI_SMOKE_BOOK) await api(`/api/addons/lore/repos/${project}/files/books%2Fgarden.pdf`, owner.accessToken, await readFile(process.env.WABI_SMOKE_BOOK), 'PUT');
}

const browser = await chromium.launch({ executablePath: process.env.WABI_BROWSER_EXECUTABLE || undefined });
const errors = [];
async function open(name) {
	const page = await (await browser.newContext({ viewport: { width: 1200, height: 900 } })).newPage();
	page.setDefaultTimeout(40_000);
	page.on('pageerror', (error) => errors.push(error.message));
	await page.goto(base);
	await page.locator('input[autocomplete="username"]').first().fill(name);
	await page.locator('input[type="password"]').first().fill(password);
	await page.keyboard.press('Enter');
	await waitForAppShell(page);
	return page;
}
const page = await open('gardener');
let other;
try {
	const go = async (who, room) => { await who.getByText(room, { exact: true }).first().click(); };
	await go(page, 'garden');
	const field = page.locator('.chat-container .composer__input');
	const send = async () => { await field.press('Enter'); await page.waitForFunction(() => document.querySelector('.chat-container .composer__input').value === ''); };
	const rows = page.locator('.mention-suggestion'), labels = page.locator('.mention-suggestion .mention-label');
	await field.waitFor();

	await field.pressSequentially('see ^');
	await rows.first().waitFor();
	assert.deepEqual(await labels.allInnerTexts(), ['^w/', '^f/', '^c/', '^b/']);
	await page.screenshot({ path: `${shots}/1-menu.png` });
	await field.press('Enter');
	assert.equal(await field.inputValue(), 'see ^w/');
	await labels.getByText('Watering guide').waitFor();
	await page.screenshot({ path: `${shots}/2-wiki.png` });
	ok('^ opens a menu, and Enter on it lists wiki pages of rooms never opened');
	await field.pressSequentially('water');
	await page.waitForFunction(() => ![...document.querySelectorAll('.mention-label')].some((row) => row.textContent === 'คู่มือ'));
	await labels.getByText('Watering guide').click();
	assert.match(await field.inputValue(), /^see \^w\/watering-guide $/);
	await field.pressSequentially('and ^f/water');
	await labels.getByText('Watering questions').waitFor();
	await field.press('Enter');
	await send();
	const sent = page.locator('.chat-container [data-ref-kind="wiki_page"]');
	await sent.waitFor();
	assert.equal(await sent.innerText(), 'Wiki · Watering guide');
	ok('a page and a thread are sent as links with their titles');

	if (lore) {
		await field.pressSequentially('^c/plan');
		await labels.getByText('My plan (old).md').waitFor();
		await page.screenshot({ path: `${shots}/3-code.png` });
		await field.press('Tab');
		await send();
		await field.pressSequentially('^c/water');
		await labels.getByText('water.ts').waitFor();
		await field.press('Tab');
		await field.press('Backspace');
		await field.pressSequentially(':2-3');
		await send();
		await page.locator('.chat-citation', { hasText: 'src/water.ts:2-3' }).waitFor();
		await page.locator('.chat-citation', { hasText: 'docs/My plan (old).md' }).waitFor();
		assert.deepEqual(await page.locator('.chat-container .code-reference').allInnerTexts(), ['docs/My plan (old).md', 'src/water.ts:2-3']);
		ok('project files are found by name and become links in an ordinary room');
	}
	await page.waitForTimeout(400);
	await page.screenshot({ path: `${shots}/4-sent.png` });

	other = await open('mira');
	await go(other, 'garden');
	const theirs = other.locator('.chat-container .composer__input');
	await theirs.waitFor();
	await theirs.pressSequentially('^w/water');
	await other.locator('.mention-label', { hasText: 'Watering guide' }).waitFor();
	await other.waitForTimeout(500);
	assert.equal(await other.locator('.mention-label', { hasText: 'secrets' }).count(), 0);
	await theirs.fill('');
	ok('a private wiki stays out of the list of somebody without access');
	await other.reload();
	await waitForAppShell(other);
	await go(other, 'garden');
	await other.locator('.chat-container [data-ref-kind="wiki_page"]').click();
	await other.getByRole('heading', { name: 'Watering guide' }).first().waitFor();
	ok('somebody who never opened that wiki reaches the page through the link');
	if (lore) {
		await go(other, 'garden');
		await other.locator('.chat-citation', { hasText: 'src/water.ts' }).click();
		await other.getByText('three').first().waitFor();
		await other.screenshot({ path: `${shots}/5-file.png` });
		ok('a code link opens the file');
	}

	if (lore && process.env.WABI_SMOKE_BOOK) {
		await go(page, 'garden');
		await field.pressSequentially('^b/');
		await labels.getByText('garden.pdf').waitFor();
		assert.deepEqual(await labels.allInnerTexts(), ['garden.pdf']);
		await field.press('Tab');
		await send();
		await page.locator('.chat-citation', { hasText: 'garden.pdf' }).click();
		await page.locator('.drawn-page img[src^="blob:"]').first().waitFor();
		await page.waitForTimeout(1500);
		await page.screenshot({ path: `${shots}/8-book.png` });
		await go(page, 'garden');
		await page.locator('.composer input[type="file"]:not([data-media-input]), .chat-composer input[type="file"]:not([data-media-input])').first().setInputFiles(process.env.WABI_SMOKE_BOOK);
		await page.waitForTimeout(1500);
		await field.press('Enter');
		const read = page.getByRole('button', { name: 'Open garden.pdf in the Reader' });
		await read.waitFor();
		await page.screenshot({ path: `${shots}/9-card.png` });
		await read.click();
		await page.locator('.drawn-page img[src^="blob:"]').first().waitFor();
		ok('a book in a project and one sent in chat open in the Reader');
	}

	await go(page, 'talk');
	await page.getByText('Watering questions').first().click();
	await page.locator('.forum-reply-open').click();
	const post = page.locator('.forum-composer-textarea');
	await post.pressSequentially('^');
	await rows.first().waitFor();
	await page.waitForTimeout(400);
	await page.screenshot({ path: `${shots}/6-forum.png` });
	await post.press('Escape');
	assert.equal(await rows.count(), 0);
	assert.equal(await post.isVisible(), true, 'Escape closes the list, not the reply');
	await post.pressSequentially('w/guide');
	await labels.getByText('Watering guide').waitFor();
	await post.press('Enter');
	assert.equal(await post.inputValue(), '^w/watering-guide ');
	await post.pressSequentially('^w/');
	await labels.getByText('คู่มือ').click();
	assert.match(await post.inputValue(), /\[คู่มือ\]\(http.*wiki_page/);
	await post.pressSequentially('by @mir');
	await labels.getByText('mira').click();
	if (lore) { await post.pressSequentially('^c/water'); await labels.getByText('water.ts').waitFor(); await post.press('Enter'); }
	await post.pressSequentially(':jo');
	await page.locator('.emoji-suggestion').first().waitFor();
	await post.press('Tab');
	assert.match(await post.inputValue(), /😂 $/);
	await page.locator('.forum-post-btn').click();
	await page.locator('.object-card', { hasText: 'Watering guide' }).waitFor();
	if (lore) await page.locator('.lore-preview', { hasText: 'water.ts' }).waitFor();
	await page.screenshot({ path: `${shots}/7-post.png` });
	ok('a forum post has the same lists, and its links work');
	assert.deepEqual(errors, []);
	console.log(JSON.stringify({ shots }));
} catch (error) {
	await page.screenshot({ path: `${shots}/failed.png` }).catch(() => {});
	await other?.screenshot({ path: `${shots}/failed-other.png` }).catch(() => {});
	console.log(shots, errors);
	throw error;
} finally {
	await browser.close();
	await vite.close();
	await server.stop();
	await rm(loreData, { recursive: true, force: true });
}
