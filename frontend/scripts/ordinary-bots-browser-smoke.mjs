// Make a bot on the page, start the example, write /roll 2d6, see the answer.
// Make an address, post to it, see the post. Desktop and phone width.
//
//   node scripts/ordinary-bots-browser-smoke.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { chromium } from 'playwright';
import { emptyServer } from './disposable-server.mjs';
import { waitForAppShell } from './smoke-shell.mjs';

const shots = process.env.WABI_E2E_SHOTS;
const server = await emptyServer();
const base = server.origin;
const password = randomUUID();
async function api(path, token, body, method = body ? 'POST' : 'GET', headers = {}) {
	const response = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) });
	const data = await response.json().catch(() => null);
	assert(response.ok, `${path}: ${response.status} ${JSON.stringify(data)}`);
	return data;
}
assert.equal((await api('/api/setup/status')).setupRequired, true);
const owner = await api('/api/auth/register', null, { username: 'gardener', handle: 'gardener', password });
await api('/api/server-center/reception/complete', owner.accessToken, {});
const room = await api('/api/channels', owner.accessToken, { name: 'porch', channel_type: 'text' });
const roomId = room.channelId ?? room.channel_id ?? room.id;

const browser = await chromium.launch({ headless: process.env.WABI_E2E_HEADFUL !== '1', executablePath: process.env.WABI_BROWSER_EXECUTABLE || undefined });
async function open(viewport) {
	const page = await (await browser.newContext({ viewport, deviceScaleFactor: 2 })).newPage();
	page.setDefaultTimeout(20000);
	return page;
}
async function signIn(page) {
	await page.goto(base);
	await page.locator('input[autocomplete="username"]').first().fill('gardener');
	await page.locator('input[type="password"]').first().fill(password);
	await page.keyboard.press('Enter');
	await waitForAppShell(page);
}
async function shot(page, name) {
	if (!shots) return;
	await page.screenshot({ path: join(shots, name), fullPage: false });
}

const wide = { width: 1280, height: 800 }, phone = { width: 390, height: 844 };
const page = await open(wide);
await signIn(page);
await page.goto(base + '/');
// Server Center is reached from the app; open it by the known path if the shell uses one.
await page.getByRole('button', { name: /server center|server/i }).first().click({ timeout: 5000 }).catch(() => {});
await page.getByRole('link', { name: /AI and bots|AI/ }).first().click({ timeout: 8000 }).catch(async () => {
	await page.goto(base + '/admin');
});
await page.getByRole('button', { name: 'Add' }).click();
await shot(page, 'three-choices.png');
await page.getByRole('button', { name: 'Make a bot' }).click();
await page.locator('input.w-field').first().fill('dice');
await page.locator('input[type="password"]').fill(password);
await page.getByRole('button', { name: 'Make a bot' }).click();
await page.getByText('dice is ready').waitFor();
await shot(page, 'bot-key.png');
const program = await page.locator('pre').innerText();
assert(program.includes(base) && program.includes('Bot '), 'the program has the address and a key');
const folder = await mkdtemp(join(tmpdir(), 'wabi-dice-'));
await writeFile(join(folder, 'dice.mjs'), program);
const bot = spawn('node', ['dice.mjs'], { cwd: folder, stdio: 'ignore' });
await page.getByText("It's here").waitFor({ timeout: 30000 });

await page.goto(base + '/');
await waitForAppShell(page);
await page.getByText('porch').first().click();
const box = page.locator('textarea').first();
await box.fill('/');
await page.getByText('/roll').waitFor();
await shot(page, 'slash-roll.png');
await box.fill('/roll 2d6');
await page.keyboard.press('Enter');
await page.getByText('/roll 2d6').waitFor();
await page.locator('.message, [data-message-id]').filter({ hasText: /\d/ }).first().waitFor({ timeout: 20000 });
await shot(page, 'dice-chat.png');

await page.getByRole('button', { name: /server center|server/i }).first().click({ timeout: 5000 }).catch(() => {});
await page.getByRole('button', { name: 'Add' }).click();
await page.getByRole('button', { name: 'An address that posts' }).click();
await page.locator('input.w-field').first().fill('news');
await page.locator('input[type="password"]').fill(password);
await page.getByRole('button', { name: 'An address that posts' }).click();
await page.getByText('The address is ready').waitFor();
const address = (await page.locator('pre').first().innerText()).trim();
const posted = await fetch(address, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'from the address' }) });
assert.equal(posted.status, 200);
await page.goto(base + '/');
await waitForAppShell(page);
await page.getByText('porch').first().click();
await page.getByText('from the address').waitFor();

const github = address.replace(/\/?$/, '') + '/github';
await fetch(github, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-GitHub-Event': 'push' }, body: JSON.stringify({ ref: 'refs/heads/main', commits: [{}], pusher: { name: 'hana' }, repository: { full_name: 'club/app' } }) });
await page.getByText(/pushed 1 commit/).waitFor();
await shot(page, 'github-post.png');

const phonePage = await open(phone);
await signIn(phonePage);
await phonePage.getByRole('button', { name: /server center|server/i }).first().click({ timeout: 5000 }).catch(() => {});
await shot(phonePage, 'phone.png');
assert.equal(await phonePage.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);

bot.kill('SIGTERM');
await browser.close();
await server.stop();
console.log('ok ordinary bots');
