// A member signs an app in to their own AI: the real app in a real browser and a real (disposable)
// server, with a small MCP client. Also the owner's switch for members' AIs in rooms.
//
//   node scripts/member-ai-allow-browser-smoke.mjs
//
// Asking for the AI, approving it, its address and its rooms are requests to the server here; the
// page for them is tried in my-ai-browser-smoke.mjs. WABI_E2E_URL names an empty server to use; never one that is in use.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { chromium } from 'playwright';
import { AiAppClient as Client } from './ai-app-client.mjs';
import { emptyServer } from './disposable-server.mjs';
import { waitForAppShell } from './smoke-shell.mjs';

const server = await emptyServer();
const base = server.origin;
const shots = await mkdtemp(`${process.env.WABI_E2E_SHOTS ?? tmpdir()}/wabi-member-ai-shots-`);
const ok = (what) => console.log(`ok  ${what}`);
const password = randomUUID();
async function send(path, token, body, headers = {}, method = body ? 'POST' : 'GET') {
	const response = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) });
	return { status: response.status, data: await response.json().catch(() => null) };
}
async function api(...args) {
	const { status, data } = await send(...args);
	assert(status < 300, `${args[0]}: ${status} ${JSON.stringify(data)}`);
	return data;
}
const register = async (name) => (await api('/api/auth/register', null, { username: name, handle: name, password })).accessToken;
const owner = await register('gardener'), keeper = await register('helper');
const proof = async (token) => ({ 'X-Stepup-Token': (await api('/api/auth/stepup', token, { password })).stepupToken });
const made = await api('/api/channels', owner, { name: 'Kitchen table', channel_type: 'text' });
const channelId = made.channelId ?? made.channel_id ?? made.id ?? made.channel?.channelId ?? made.channel?.id;
await api(`/api/channels/${channelId}/join`, keeper, {});
const { requestId } = await api('/api/bot/member-ai/request', keeper, { username: 'robin' });
const { botUserId } = await api('/api/bot/member-ai/approve', owner, { requestId }, await proof(owner));
const { url } = await api('/api/bot/member-ai/connect', keeper, { botUserId, app: 'codex', origin: base });
const place = () => send('/api/bot/member-ai/channel-access', keeper, { botUserId, channelId, allow: true });
assert.equal((await place()).status, 200);

const browser = await chromium.launch({ headless: process.env.WABI_E2E_HEADFUL !== '1', executablePath: process.env.WABI_BROWSER_EXECUTABLE || undefined });
try {
	const errors = [];
	const open = async (viewport) => {
		const page = await (await browser.newContext({ viewport, deviceScaleFactor: 2 })).newPage();
		page.setDefaultTimeout(15000);
		page.on('pageerror', (error) => errors.push(error.message));
		return page;
	};
	const client = new Client(url);
	const start = await client.start();
	const signedIn = async (name) => {
		const page = await open({ width: 390, height: 844 });
		await page.route(`${client.back}*`, (route) => route.fulfill({ body: 'back' }));
		await page.goto(start);
		await page.locator('#ai-name').fill(name);
		await page.locator('#ai-password').fill(password);
		await page.getByRole('button', { name: 'Sign in' }).click();
		return page;
	};
	const stranger = await signedIn('gardener');
	await stranger.getByText('This AI connection was removed').waitFor();
	assert.equal(await stranger.getByRole('button', { name: 'Allow', exact: true }).count(), 0);
	assert.doesNotMatch(await stranger.innerText('main'), /robin/);
	ok('for the owner of the server the address does not exist');

	const phone = await signedIn('helper');
	try {
		await phone.getByRole('heading', { name: 'Connect Codex to your AI @robin?' }).waitFor();
		assert.deepEqual(await phone.locator('.rooms li').allTextContents(), ['#Kitchen table']);
		for (const text of ['The server, its owner and the AI app can read that chat.', 'At first only you, and other AIs of yours, can call it.', 'only if you started this just now on this computer', client.back]) await phone.getByText(text).first().waitFor();
		assert.equal(await phone.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
		await phone.screenshot({ path: `${shots}/1-allow.png`, fullPage: true });
		const allow = phone.getByRole('button', { name: 'Allow', exact: true });
		await phone.getByLabel('Your Wabi password').fill('not it');
		await allow.click();
		await phone.getByRole('alert').filter({ hasText: 'not right' }).waitFor();
		assert.equal(await phone.getByLabel('Your Wabi password').inputValue(), '');
		await phone.getByLabel('Your Wabi password').fill(password);
		await allow.click();
		await phone.waitForURL(/45997\/callback\?code=/);
	} catch (error) { await phone.screenshot({ path: `${shots}/failed-allow.png` }); throw error; }
	await client.finish(phone.url());
	assert.deepEqual((await client.tool('list_rooms')).items.map((item) => item.name), ['Kitchen table']);
	assert((await client.tool('message_my_person', { text: 'I am here.' })).messageId);
	ok('its keeper reads what it may do, types their password and presses Allow; a wrong password stays on the page');

	const page = await open({ width: 1200, height: 950 });
	try {
		await page.goto(base);
		await page.locator('input[autocomplete="username"]').first().fill('gardener');
		await page.locator('input[type="password"]').first().fill(password);
		await page.keyboard.press('Enter');
		await waitForAppShell(page);
		await page.getByRole('button', { name: 'Settings', exact: true }).first().click();
		const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
		await settings.getByRole('tablist').getByRole('tab', { name: 'Admin', exact: true }).click();
		await settings.locator('.admin-destination').first().click();
		const admin = page.locator('.admin-center-stage');
		await admin.getByRole('navigation', { name: 'Server Center sections', exact: true }).getByRole('button', { name: 'AI and bots', exact: true }).click();
		const toggle = admin.getByRole('switch', { name: 'Members may let their own AI into rooms' });
		await toggle.scrollIntoViewIfNeeded();
		assert.equal(await toggle.getAttribute('aria-checked'), 'true');
		await toggle.click();
		await page.waitForFunction((element) => element?.getAttribute('aria-checked') === 'false', await toggle.elementHandle()).catch(() => {});
		for (let tries = 0; tries < 50 && (await place()).status !== 403; tries++) await page.waitForTimeout(100);
		assert.equal((await place()).status, 403);
		assert.deepEqual((await client.tool('list_rooms')).items.map((item) => item.name), ['Kitchen table'], 'it stays where it is');
		await page.screenshot({ path: `${shots}/2-switch.png` });
		await admin.getByRole('switch', { name: 'Members may let their own AI into rooms' }).click();
		await admin.locator('input[type="password"]:focus').fill(password);
		await page.keyboard.press('Enter');
		for (let tries = 0; tries < 50 && (await place()).status !== 200; tries++) await page.waitForTimeout(100);
		assert.equal((await place()).status, 200);
	} catch (error) { await page.screenshot({ path: `${shots}/failed-owner.png` }); throw error; }
	ok('the owner turns "Members may let their own AI into rooms" off, and on again with their password');
	assert.deepEqual(errors, []);
	console.log(`pictures: ${shots}`);
} finally {
	await browser.close();
	await server.stop();
}
