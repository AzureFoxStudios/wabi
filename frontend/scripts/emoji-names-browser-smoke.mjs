// `:joy:` is 😂 while writing, in the sent message and in an old one, also when a sticker is called
// `joy`; a sticker is sent large. The app of this folder in a real browser, on an empty server.
//
//   node scripts/emoji-names-browser-smoke.mjs
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { chromium } from 'playwright';
import { createServer } from './browser-check-setup.mjs';
import { emptyServer } from './disposable-server.mjs';
import { waitForAppShell } from './smoke-shell.mjs';

const shots = await mkdtemp(`${process.env.WABI_E2E_SHOTS ?? tmpdir()}/wabi-emoji-shots-`);
const server = await emptyServer();
const proxy = Object.fromEntries(['/api', '/socket.io', '/uploads', '/health', '/readyz'].map((path) => [path, { target: server.origin, ws: path === '/socket.io' }]));
const vite = await createServer({ server: { host: '127.0.0.1', port: 0, proxy } });
await vite.listen();
const base = vite.resolvedUrls.local[0].replace(/\/$/, '');
const ok = (what) => console.log(`ok  ${what}`);
const api = async (path, token, body) => {
	const form = body instanceof FormData;
	const response = await fetch(server.origin + path, { method: 'POST', headers: { ...(form ? {} : { 'Content-Type': 'application/json' }), ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: form ? body : JSON.stringify(body) });
	const data = await response.json().catch(() => null);
	assert(response.ok, `${path}: ${response.status} ${JSON.stringify(data)}`);
	return data;
};
const password = randomUUID();
const owner = await api('/api/auth/register', null, { username: 'gardener', handle: 'gardener', password });
const made = await api('/api/channels', owner.accessToken, { name: 'garden', channel_type: 'text' });
const room = made.channelId ?? made.channel_id ?? made.id ?? made.channel?.id;
const picture = await readFile(new URL('../static/icon-192.png', import.meta.url));
for (const name of ['joy', 'seal_joy']) {
	const form = new FormData();
	for (const [key, value] of Object.entries({ name, displayName: name, category: 'Sprouts', type: 'sticker' })) form.append(key, value);
	form.append('file', new Blob([picture], { type: 'image/png' }), `${name}.png`);
	await api('/api/emoji/upload', owner.accessToken, form);
}
await api('/api/messages', owner.accessToken, { channel_id: room, content: 'old and plain :joy: here' });

const browser = await chromium.launch({ executablePath: process.env.WABI_BROWSER_EXECUTABLE || undefined });
const page = await (await browser.newContext({ viewport: { width: 1200, height: 900 } })).newPage();
page.setDefaultTimeout(40_000);
try {
	await page.goto(base);
	await page.locator('input[autocomplete="username"]').first().fill('gardener');
	await page.locator('input[type="password"]').first().fill(password);
	await page.keyboard.press('Enter');
	await waitForAppShell(page);
	await page.getByText('garden', { exact: true }).first().click();
	const composer = page.locator('.chat-container .composer__input');
	const messages = page.locator('.chat-container');
	await composer.waitFor();
	await messages.getByText('old and plain 😂 here').waitFor();
	ok('a message stored with :joy: shows 😂');

	await composer.pressSequentially('so :jo');
	const rows = page.locator('.emoji-suggestion');
	await rows.first().waitFor();
	assert.match(await rows.first().innerText(), /^😂\s*:joy:$/);
	await page.screenshot({ path: `${shots}/1-suggestions.png` });
	await composer.pressSequentially('y: ');
	assert.equal(await composer.inputValue(), 'so 😂 ');
	await composer.pressSequentially('funny');
	assert.equal(await composer.inputValue(), 'so 😂 funny', 'the cursor stays behind the emoji');
	await composer.press('Enter');
	await messages.getByText('so 😂 funny').waitFor();
	ok(':joy: turns into 😂 while writing and is sent that way');

	await composer.pressSequentially(':fir');
	await rows.first().waitFor();
	await composer.press('Tab');
	assert.equal(await composer.inputValue(), '🔥 ');
	await composer.fill('');
	ok('a suggestion puts the emoji itself in the text');

	await page.locator('.chat-container .composer').getByRole('button', { name: /emoji/i }).first().click();
	const search = page.locator('.emoji-picker input').first();
	await search.fill('joy');
	assert.match(await page.locator('.emoji-picker .emoji-btn').first().getAttribute('title'), /tears of joy/);
	await page.locator('.emoji-picker .emoji-btn').first().click();
	assert.equal(await composer.inputValue(), '😂');
	await composer.fill('');
	ok('searching joy in the picker finds 😂 first and puts it in');

	await composer.pressSequentially('`:joy:` at 10:100:5');
	assert.equal(await composer.inputValue(), '`:joy:` at 10:100:5');
	await composer.fill('');
	ok('code and times stay as written');

	await composer.pressSequentially(':seal_joy:');
	await composer.press('Escape');
	await page.locator('.chat-container .composer__send').click();
	const large = messages.locator('img.emoji-large');
	await large.waitFor();
	assert.match(await large.getAttribute('src'), /\/uploads\//);
	await page.screenshot({ path: `${shots}/2-messages.png` });
	ok('a sticker is a large picture of its own');
	console.log(JSON.stringify({ shots }));
} catch (error) {
	await page.screenshot({ path: `${shots}/failed.png` }).catch(() => {});
	console.log(shots);
	throw error;
} finally {
	await browser.close();
	await vite.close();
	await server.stop();
}
