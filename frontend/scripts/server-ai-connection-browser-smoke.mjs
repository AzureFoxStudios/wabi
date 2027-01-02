// Connects an AI to a whole Wabi server the way people do: the real app in a real browser, a real
// (disposable) server, a small MCP client that signs in and uses the rooms and, when WABI_E2E_CODEX
// names the Codex command, Codex itself.
//
//   WABI_E2E_CODEX=codex node scripts/server-ai-connection-browser-smoke.mjs
//
// It starts an empty server of its own (disposable-server.mjs). WABI_E2E_URL names another one, which
// must be empty too: this makes its owner account. Never point it at a server in use.
// WABI_E2E_OWNER names that account, so that two servers can have different owners.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { chromium } from 'playwright';
import { AiAppClient as Client } from './ai-app-client.mjs';
import { emptyServer } from './disposable-server.mjs';
import { resizeWindow, waitForAppShell } from './smoke-shell.mjs';
import { openDmConversation } from './smoke-shell.mjs';

const server = await emptyServer();
const base = server.origin;
const ownerName = process.env.WABI_E2E_OWNER ?? 'gardener';
const shots = await mkdtemp(`${process.env.WABI_E2E_SHOTS ?? tmpdir()}/wabi-server-ai-shots-`);
const home = await mkdtemp(`${tmpdir()}/wabi-server-ai-codex-`);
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
const owner = await register(ownerName), member = await register('helper'), other = await register('neighbour');
const room = {};
for (const [name, channel_type, people] of [['Garden club', 'planning', [member]], ['Kitchen table', 'text', [member]], ['Recipes', 'forum', [member]], ['Cellar', 'text', []], ['Diary', 'text', [member]]]) {
	const made = await api('/api/channels', owner.accessToken, { name, channel_type });
	room[name] = made.channelId ?? made.channel_id ?? made.id ?? made.channel?.channelId ?? made.channel?.id;
	assert(room[name], JSON.stringify(made));
	for (const person of people) await api(`/api/channels/${room[name]}/join`, person.accessToken, {});
}
await api(`/api/server-center/ai-spaces/${room.Diary}`, owner.accessToken, { mode: 'human' }, 'PUT');
// Community rooms are open to who joins them, so the Cellar is kept for staff.
await api(`/api/server-center/channel-gates/${room.Cellar}`, owner.accessToken, { minRole: 'moderator' }, 'PUT');

const browser = await chromium.launch({ headless: process.env.WABI_E2E_HEADFUL !== '1', executablePath: process.env.WABI_BROWSER_EXECUTABLE || undefined });
let codex;
try {
	const errors = [];
	const open = async (viewport) => {
		const context = await browser.newContext({ viewport, deviceScaleFactor: 2, permissions: ['clipboard-read', 'clipboard-write'] });
		const page = await context.newPage();
		page.setDefaultTimeout(15000);
		page.on('pageerror', (error) => errors.push(error.message));
		return page;
	};
	const fits = (page) => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
	const page = await open({ width: 1200, height: 950 });
	const panel = page.locator('.ai-table'), admin = page.locator('.admin-center-stage');
	const row = panel.locator('li', { has: page.locator('strong', { hasText: /^codex$/ }) });
	const right = (name) => panel.getByRole('button', { name: new RegExp(`^#${name}: `) });
	const openSettings = () => row.getByRole('button', { name: 'Settings of codex' }).click();
	const openChannels = async () => {
		await page.getByRole('button', { name: 'Settings', exact: true }).first().click();
		const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
		await settings.getByRole('tablist').getByRole('tab', { name: 'Admin', exact: true }).click();
		await settings.locator('.admin-destination').first().click();
		await admin.waitFor();
		await admin.getByRole('navigation', { name: 'Server Center sections', exact: true }).getByRole('button', { name: 'AI and bots', exact: true }).click();
	};
	let invite;
	try {
		await page.goto(base);
		await page.locator('input[autocomplete="username"]').first().fill(ownerName);
		await page.locator('input[type="password"]').first().fill(password);
		await page.keyboard.press('Enter');
		await waitForAppShell(page);
		await openChannels();
		await panel.getByText('No AI and no bot yet.').waitFor();
		await page.screenshot({ path: `${shots}/1-empty.png` });
		await panel.getByRole('button', { name: 'Add', exact: true }).click();
		await panel.getByRole('button', { name: 'Connect an AI' }).click();
		await panel.getByRole('button', { name: 'Codex', exact: true }).click();
		await panel.locator('summary').click();
		for (const name of ['Garden club', 'Kitchen table', 'Recipes', 'Cellar', 'Diary']) assert.match(await right(name).getAttribute('aria-label'), /Can post/, name);
		await panel.locator('summary').click();
		await panel.getByLabel('Your Wabi password').fill('not it');
		await panel.getByRole('button', { name: 'Create invite' }).click();
		await panel.getByRole('alert').filter({ hasText: 'was not accepted' }).waitFor();
		await panel.getByLabel('Your Wabi password').fill(password);
		await panel.screenshot({ path: `${shots}/2-rooms.png` });
		await panel.getByRole('button', { name: 'Create invite' }).click();
		await panel.getByText('Human spaces were left out.').waitFor();
		await row.getByText('Nobody is signed in').waitFor();
		for (const name of ['Garden club', 'Kitchen table', 'Recipes', 'Cellar']) await panel.getByRole('button', { name: `#${name}: Can post` }).waitFor();
		await panel.getByRole('button', { name: '#Diary: Off' }).waitFor();
		await panel.getByRole('button', { name: 'Copy invite' }).click();
		await panel.getByRole('button', { name: 'Copied' }).waitFor();
		await panel.screenshot({ path: `${shots}/3-invite.png` });
		invite = await page.evaluate(() => navigator.clipboard.readText());
	} catch (error) { await page.screenshot({ path: `${shots}/failed-owner.png` }); throw error; }
	const [, name, url] = invite.match(/codex mcp add (\S+) --url (\S+)/) ?? [];
	assert(url.startsWith(`${base}/mcp/`) && !invite.includes('wbt_'), invite);
	ok('Admin has an AI page; with every room chosen the owner types one password and copies an invite with no secret in it');
	ok('human spaces stay out; every other room is saved');

	// The invited person: another browser, signed out, on a phone-sized screen.
	const phone = await open({ width: 390, height: 844 });
	const client = new Client(url);
	const start = await client.start();
	await phone.route(`${client.back}*`, (route) => route.fulfill({ body: 'back' }));
	try {
		await phone.goto(start);
		await phone.locator('#ai-name').fill('helper');
		await phone.locator('#ai-password').fill(password);
		await phone.getByRole('button', { name: 'Sign in' }).click();
		await phone.getByRole('heading', { name: `Connect Codex to the whole Wabi server at ${new URL(base).host}?` }).waitFor();
		assert.deepEqual(await phone.locator('.rooms li').allTextContents(), ['#Garden club', '#Kitchen table', '#Recipes']);
		for (const text of ['It never reaches your other private chats, groups or human spaces.', 'The server, its owner and the AI app can read that chat.', 'under the name @codex, not yours', 'only if you started this just now on this computer', client.back]) await phone.getByText(text).first().waitFor();
		assert.equal(await fits(phone), true);
		await phone.screenshot({ path: `${shots}/4-allow.png`, fullPage: true });
		await phone.getByRole('button', { name: 'Allow', exact: true }).click();
		await phone.waitForURL(/45997\/callback\?code=/);
	} catch (error) { await phone.screenshot({ path: `${shots}/failed-allow.png` }); throw error; }
	await client.finish(phone.url());
	ok('a member reads which rooms it reaches, what others see and where it returns, and presses Allow');

	assert.match((await client.rpc('initialize', { protocolVersion: '2025-06-18' })).result.instructions, /list_rooms first/);
	const tools = (await client.rpc('tools/list')).result.tools.map((tool) => tool.name);
	assert.equal(tools.length, 51, tools.join(' '));
	for (const name of ['list_rooms', 'nothing_to_add', 'prepare_file', 'finish_file', 'list_gallery', 'publish_gallery_file', 'read_my_person_notifications', 'change_my_person_notifications', 'post_in_chat']) assert(tools.includes(name), name);
	const listed = await client.tool('list_rooms');
	assert.deepEqual(listed.items.map((item) => item.name), ['Garden club', 'Kitchen table', 'Recipes']);
	const roomId = room['Garden club'];
	const card = await client.tool('create_card', { roomId, operationId: randomUUID(), title: 'Plant beans' });
	assert.equal((await client.tool('claim_card', { roomId, taskId: card.taskId, expectedRevision: card.revision })).status, 'in_progress');
	await client.tool('create_wiki', { roomId, title: 'Soil', body: 'Clay' });
	const thread = await client.tool('create_thread', { roomId: room.Recipes, title: 'Bean soup', body: 'Soak overnight' });
	assert.equal((await client.tool('read_thread', { roomId: room.Recipes, threadId: thread.threadId })).title, 'Bean soup');
	const plain = await api('/api/messages', member.accessToken, { channel_id: room['Kitchen table'], content: 'just us talking' });
	const said = await api('/api/messages', member.accessToken, { channel_id: room['Kitchen table'], content: '@codex what is for dinner?' });
	assert.match((await client.tool('reply_in_chat', { roomId: room['Kitchen table'], messageId: plain.id, text: 'Hi' })).refused, /@-mention/);
	assert((await client.tool('reply_in_chat', { roomId: room['Kitchen table'], messageId: said.id, text: 'Bean soup' })).messageId);
	ok('one sign-in works on cards, a wiki page, a forum thread and an answer in chat, in three rooms');
	const nowhere = async () => (await client.tool('read_chat', { roomId: 'ch_999999' })).refused; // it names the rooms that are open now
	for (const closed of ['Cellar', 'Diary']) assert.equal((await client.tool('read_chat', { roomId: room[closed] })).refused, await nowhere());
	ok('a staff room and a human space answer like a room that does not exist');

	// The member's own app, open while their AI writes to them for the first time.
	const app = await open({ width: 1200, height: 900 });
	try {
		await app.goto(base);
		await app.locator('input[autocomplete="username"]').first().fill('helper');
		await app.locator('input[type="password"]').first().fill(password);
		await app.keyboard.press('Enter');
		await app.locator('.messages-hub-btn:visible').first().waitFor();
		const sentFirst = await client.tool('message_my_person', { text: 'The beans are planted.' });
		assert(sentFirst.messageId, JSON.stringify(sentFirst));
		const botUserId = (await api('/api/ai-connections/server', owner.accessToken)).connections[0].botUserId;
		const chat = `dm-${[`user-${botUserId}`, `user-${member.user.id}`].sort().join('-')}`;
		await openDmConversation(app, chat);
		const talk = app.locator('.dm-conversation');
		await talk.getByText('The beans are planted.').first().waitFor();
		await talk.locator('.privacy-badge[data-state^="server-readable"]').first().waitFor();
		await talk.locator('.composer__input').fill('Water them too, please');
		await talk.locator('.composer__send').click();
		await talk.getByText('Water them too, please').first().waitFor();
		let heard;
		for (let tries = 0; tries < 40 && heard?.items[0]?.fromYou !== false; tries++) { await new Promise((resolve) => setTimeout(resolve, 250)); heard = await client.tool('read_my_private_chat'); }
		assert.deepEqual(heard.items.map((item) => [item.text, item.fromYou]), [['Water them too, please', false], ['The beans are planted.', true]]);
		await client.tool('message_my_person', { text: 'Watered.' });
		await talk.getByText('Watered.').first().waitFor();
		await app.screenshot({ path: `${shots}/4b-private-chat.png` });
	} catch (error) { await app.screenshot({ path: `${shots}/failed-private-chat.png` }); throw error; }
	ok('the AI writes to its own person first, the chat appears by itself, and both can write in it');

	if (process.env.WABI_E2E_CODEX) {
		await writeFile(`${home}/config.toml`, 'mcp_oauth_credentials_store = "file"\n');
		const env = { ...process.env, CODEX_HOME: home, BROWSER: '/bin/true' };
		delete env.DISPLAY; delete env.WAYLAND_DISPLAY;
		codex = spawn(process.env.WABI_E2E_CODEX, ['mcp', 'add', name, '--url', url], { env, stdio: ['ignore', 'pipe', 'pipe'] });
		let spoken = '';
		const exit = new Promise((resolve) => codex.on('close', resolve));
		const address = await new Promise((resolve, reject) => {
			const read = (chunk) => { spoken += chunk; const found = spoken.match(/https?:\/\/\S+\/connect-ai\/\S+/); if (found) resolve(found[0]); };
			codex.stdout.on('data', read); codex.stderr.on('data', read);
			exit.then(() => reject(new Error(`Codex stopped: ${spoken}`)));
			setTimeout(() => reject(new Error(`Codex gave no address: ${spoken}`)), 20000).unref();
		});
		const desk = await open({ width: 1200, height: 900 });
		await desk.goto(address);
		await desk.locator('#ai-name').fill('neighbour');
		await desk.locator('#ai-password').fill(password);
		await desk.getByRole('button', { name: 'Sign in' }).click();
		await desk.getByText('Right now that is no room.').waitFor();
		await desk.screenshot({ path: `${shots}/5-allow-desktop.png` });
		await desk.getByRole('button', { name: 'Allow', exact: true }).click();
		assert.equal(await exit, 0, spoken);
		assert.match(spoken, /success/i);
		const kept = JSON.parse(await readFile(`${home}/.credentials.json`, 'utf8'));
		const token = Object.values(kept).find((entry) => entry.server_name === name)?.access_token;
		assert(token, 'Codex kept a sign-in');
		const theirs = Object.assign(new Client(url), { tokens: { access_token: token } });
		assert.match((await theirs.tool('list_rooms')).note, /No room is open to this connection yet/);
		await api(`/api/channels/${room['Garden club']}/join`, other.accessToken, {});
		assert.deepEqual((await theirs.tool('list_rooms')).items.map((item) => item.name), ['Garden club']);
		ok('Codex itself signs in; its member gets only the rooms they are in, without signing in again');
	}

	// The owner changes what it may do where, in its row.
	try {
		await page.reload();
		await openChannels();
		await row.getByText('helper').first().waitFor();
		await openSettings();
		await right('Kitchen table').click();
		await page.getByRole('menuitemradio', { name: 'Off' }).click();
		await page.screenshot({ path: `${shots}/6-change-rooms.png` });
		await panel.getByRole('button', { name: 'Save 1 change' }).click();
		await panel.getByText('Saved.', { exact: true }).waitFor();
		await panel.getByRole('button', { name: '#Kitchen table: Off' }).waitFor();
	} catch (error) { await page.screenshot({ path: `${shots}/failed-rooms.png` }); throw error; }
	assert.equal((await client.tool('read_chat', { roomId: room['Kitchen table'] })).refused, await nowhere());
	ok('a room the owner takes away is closed at the next call');

	// A new channel: one box in the form it is made with.
	try {
		await admin.getByRole('button', { name: 'Back to workspace' }).click();
		await page.locator('.messages-hub-btn:visible').first().waitFor();
		await page.evaluate(() => window.dispatchEvent(new CustomEvent('wabi:create-channel', { detail: { type: 'forum' } })));
		const form = page.locator('.create-channel-dialog');
		await form.locator('#create-channel-name').fill('greenhouse');
		const box = form.getByLabel('AI can use this channel (@codex)');
		assert.equal(await box.isChecked(), false);
		await box.check();
		await page.screenshot({ path: `${shots}/6b-new-channel.png` });
		await form.getByRole('button', { name: 'Create channel' }).click();
		await form.waitFor({ state: 'detached' });
		await openChannels();
		await openSettings();
		await panel.getByRole('button', { name: '#greenhouse: Can post' }).waitFor();
	} catch (error) { await page.screenshot({ path: `${shots}/failed-new-channel.png` }); throw error; }
	const greenhouse = (await api('/api/channels', member.accessToken)).channels.find((entry) => entry.name === 'greenhouse');
	await api(`/api/channels/${greenhouse.id}/join`, member.accessToken, {});
	assert((await client.tool('list_rooms')).items.some((item) => item.roomId === greenhouse.id));
	ok('the owner lets AI into a new channel with one tick while making it');

	await resizeWindow(page, { width: 390, height: 844 });
	await panel.scrollIntoViewIfNeeded();
	assert.equal(await fits(page), true);
	await panel.screenshot({ path: `${shots}/7-phone.png` });
	await openSettings();
	await panel.getByRole('button', { name: 'Add', exact: true }).click();
	await panel.getByRole('button', { name: 'Connect an AI' }).click();
	await panel.getByText(/^Every channel \(\d+\)/).waitFor();
	await panel.screenshot({ path: `${shots}/8-phone-form.png` });
	assert.equal(await fits(page), true);
	await panel.getByRole('button', { name: 'Cancel' }).click();
	await row.getByRole('button', { name: 'Disconnect codex' }).click();
	await page.getByRole('alertdialog').getByRole('button', { name: 'Disconnect', exact: true }).click();
	await panel.getByText('codex is disconnected.').waitFor();
	assert.equal((await client.rpc('ping')).status, 404);
	ok('disconnecting it ends access');
	assert.deepEqual(errors, []);
	console.log(JSON.stringify({ passed: passed.length, shots }));
} finally {
	codex?.kill();
	await browser.close();
	await server.stop();
	await rm(home, { recursive: true, force: true });
}
