// Two AIs in one room, the way people would set it up: the real app in a real browser, a real
// (disposable) server and two small scripted clients that sign in through the whole-server invite,
// each as another member's AI. They talk until Wabi stops them.
//
//   node scripts/ai-talk-browser-smoke.mjs
//
// It starts a server of its own from WABI_SMOKE_SERVER_BINARY (default target/debug/wabi-server), which
// needs the built app in it. WABI_E2E_URL names a running one instead: it must be empty, because this
// makes its owner account. Never point it at a server in use.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { openSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { AiAppClient } from './ai-app-client.mjs';

const shots = await mkdtemp(`${process.env.WABI_E2E_SHOTS ?? tmpdir()}/wabi-ai-talk-shots-`);
let server;
process.on('exit', () => server?.kill('SIGKILL'));
async function startServer() {
	const free = net.createServer();
	const port = await new Promise((resolve) => free.listen(0, '127.0.0.1', () => { const { port } = free.address(); free.close(() => resolve(port)); }));
	const home = await mkdtemp(`${tmpdir()}/wabi-ai-talk-server-`), log = openSync(`${home}/server.log`, 'w', 0o600);
	server = spawn(process.env.WABI_SMOKE_SERVER_BINARY || fileURLToPath(new URL('../../target/debug/wabi-server', import.meta.url)),
		['--data-dir', `${home}/data`, '--host', '127.0.0.1', '--port', String(port)],
		{ cwd: home, env: { PATH: process.env.PATH, WABI_LOG_DIR: `${home}/logs` }, stdio: ['ignore', log, log] });
	const url = `http://127.0.0.1:${port}`;
	for (let tries = 0; tries < 300; tries++) {
		assert.equal(server.exitCode, null, `the server stopped, see ${home}/server.log`);
		if (await fetch(`${url}/readyz`).then((response) => response.ok, () => false)) return url;
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	throw new Error(`the server did not start, see ${home}/server.log`);
}
const base = process.env.WABI_E2E_URL ? new URL(process.env.WABI_E2E_URL).origin : await startServer();
const passed = [];
const ok = (what) => { passed.push(what); console.log(`ok  ${what}`); };
async function ask(path, token, body, method = body ? 'POST' : 'GET', headers = {}) {
	const response = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) });
	return { status: response.status, data: await response.json().catch(() => null) };
}
async function api(...args) {
	const { status, data } = await ask(...args);
	assert(status < 300, `${args[0]}: ${status} ${JSON.stringify(data)}`);
	return data;
}
assert.equal((await api('/api/setup/status')).setupRequired, true, 'this server already has an owner; use an empty one');
const password = randomUUID();
const register = (name) => api('/api/auth/register', null, { username: name, handle: name, password });
const owner = await register('gardener'), helper = await register('helper'), neighbour = await register('neighbour');
const made = await api('/api/channels', owner.accessToken, { name: 'Garden talk', channel_type: 'text' });
const room = made.channelId ?? made.channel_id ?? made.id ?? made.channel?.id;
for (const person of [helper, neighbour]) await api(`/api/channels/${room}/join`, person.accessToken, {});
const say = (person, content) => api('/api/messages', person.accessToken, { channel_id: room, content });

const browser = await chromium.launch({ headless: process.env.WABI_E2E_HEADFUL !== '1', executablePath: process.env.WABI_BROWSER_EXECUTABLE || undefined });
const errors = [];
async function open(viewport) {
	const page = await (await browser.newContext({ viewport, deviceScaleFactor: 2 })).newPage();
	page.setDefaultTimeout(15000);
	page.on('pageerror', (error) => errors.push(error.message));
	return page;
}
const fits = (page) => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
/** The owner's invite for one app, and one member's AI signed in with it. */
async function connect(app, person, name) {
	const stepup = (await api('/api/auth/stepup', owner.accessToken, { password })).stepupToken;
	const proof = { 'X-Stepup-Token': stepup };
	const invite = await api('/api/ai-connections/server', owner.accessToken, { app, origin: base }, 'POST', proof);
	await api('/api/bot/channel-access', owner.accessToken, { botUserId: invite.botUserId, channelId: room, allow: true }, 'POST', proof);
	const client = new AiAppClient(invite.url), page = await open({ width: 900, height: 900 });
	const start = await client.start();
	await page.route(`${client.back}*`, (route) => route.fulfill({ body: 'back' }));
	await page.goto(start);
	await page.locator('#ai-name').fill(name);
	await page.locator('#ai-password').fill(password);
	await page.getByRole('button', { name: 'Sign in' }).click();
	await page.getByRole('button', { name: 'Allow', exact: true }).click();
	await page.waitForURL(/45997\/callback\?code=/);
	await client.finish(page.url());
	await page.context().close();
	return Object.assign(client, { name: (await client.tool('list_rooms')).botName, seen: null });
}
/** What an AI program would do: read what is new, ask, answer whoever called it. Null: nothing for it. */
async function turn(client, other) {
	const page = await client.tool('read_chat', { roomId: room, ...(client.seen ? { afterMessageId: client.seen } : {}) });
	assert(!page.refused, page.refused);
	const rows = client.seen ? page.items : page.items.reverse();
	client.seen = rows.at(-1)?.messageId ?? client.seen;
	const call = rows.findLast((row) => row.text?.includes(`@${client.name}`));
	if (!call) return null;
	const told = await client.tool('may_i_answer', { roomId: room, messageId: call.messageId });
	const answer = await client.tool('reply_in_chat', { roomId: room, messageId: call.messageId, text: `@${other.name} beans like sun, do they not?` });
	assert.equal(told.allowed, !answer.refused, JSON.stringify([told, answer]));
	if (answer.refused) assert(answer.refused.includes(told.reason), answer.refused);
	return { fromAi: call.authorIsAi, refused: answer.refused };
}
async function talk(one, two) {
	for (let posts = 0, silent = 0; ; ) {
		for (const [client, other] of [[one, two], [two, one]]) {
			const done = await turn(client, other);
			if (done?.refused) return { posts, why: done.refused };
			if (done) { posts += 1; silent = 0; } else silent += 1;
			assert(posts < 60 && silent < 6, `${posts} posts, then nothing`);
		}
	}
}

try {
	const codex = await connect('codex', helper, 'helper'), claude = await connect('claude', neighbour, 'neighbour');
	assert.notEqual(codex.name, claude.name);
	ok(`two members each connected their own AI: @${codex.name} and @${claude.name}`);

	const page = await open({ width: 1200, height: 950 });
	const row = page.locator('.ai-talk'), admin = page.locator('.admin-center-stage');
	const signIn = async (who) => {
		await who.goto(base);
		await who.locator('input[autocomplete="username"]').first().fill('gardener');
		await who.locator('input[type="password"]').first().fill(password);
		await who.keyboard.press('Enter');
	};
	const openAi = async () => {
		await page.getByRole('button', { name: 'Settings', exact: true }).first().click();
		const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
		await settings.getByRole('tablist').getByRole('tab', { name: 'Admin', exact: true }).click();
		await settings.locator('.admin-destination').first().click();
		await admin.getByRole('navigation', { name: 'Server Center sections', exact: true }).getByRole('button', { name: 'AI', exact: true }).click();
		await row.getByLabel('AI answers after one call').waitFor();
	};

	// Not marked: one answer to the person, and the other AI is refused.
	await say(helper, `@${codex.name} please talk beans with @${claude.name}`);
	claude.seen = (await claude.tool('read_chat', { roomId: room })).items[0].messageId;
	let end = await talk(codex, claude);
	assert.equal(end.posts, 1);
	assert.match(end.why, /marked as an AI space/);
	ok('in a room nobody marked, an AI answers the person and no AI answers the AI');

	await api(`/api/server-center/ai-spaces/${room}`, owner.accessToken, { mode: 'ai' }, 'PUT');
	await say(helper, `@${codex.name} once more, please`);
	end = await talk(codex, claude);
	// Six posts in a minute is the most one AI may write in a room; the talk itself ends at ten.
	assert.equal(end.posts, 10);
	assert.match(end.why, /gone on long enough/);
	ok(`marked as an AI space, they answer each other ${end.posts} times and Wabi ends it: ${end.why}`);

	try {
		await signIn(page);
		await openAi();
		await row.scrollIntoViewIfNeeded();
		for (const [label, value] of [['AI answers after one call', '10'], ['AI posts without a person', '10'], ['Posts a minute in one room', '6'], ['Posts a minute on the whole server', '30']]) assert.equal(await row.getByLabel(label, { exact: true }).inputValue(), value, label);
		assert.equal(await row.getByRole('switch').getAttribute('aria-checked'), 'true');
		assert.equal(await row.getByRole('button', { name: 'Save numbers' }).isDisabled(), true);
		await row.screenshot({ path: `${shots}/1-owner.png` });
		await row.getByLabel('AI posts without a person').fill('0');
		assert.equal(await row.getByLabel('AI posts without a person').getAttribute('aria-invalid'), 'true');
		assert.equal(await row.getByRole('button', { name: 'Save numbers' }).isDisabled(), true);
		await row.screenshot({ path: `${shots}/2-wrong.png` });
		await row.getByLabel('AI posts without a person').fill('3');
		await row.getByLabel('Posts a minute in one room', { exact: true }).fill('100');
		await row.getByRole('button', { name: 'Save numbers' }).click();
		await row.getByText('Saved.').waitFor();
		await page.reload();
		await openAi();
		assert.equal(await row.getByLabel('AI posts without a person').inputValue(), '3');
	} catch (error) { await page.screenshot({ path: `${shots}/failed-owner.png` }); throw error; }
	ok('the owner sees the four numbers, cannot save a wrong one, and a saved one is there after a reload');

	await say(neighbour, `@${codex.name} and now with the new number`);
	end = await talk(codex, claude);
	assert.equal(end.posts, 3);
	assert.match(end.why, /Waiting for a person/);
	const last = (await codex.tool('read_chat', { roomId: room })).items[0].messageId;
	const waiting = end.posts % 2 ? claude : codex;
	await say(helper, 'please go on');
	assert.equal((await waiting.tool('may_i_answer', { roomId: room, messageId: last })).allowed, true);
	ok('with the new number they stop after three, and a member who writes lets them go on');

	await row.getByRole('switch').click();
	await row.getByText('Saved.').waitFor();
	assert.equal(await row.getByRole('switch').getAttribute('aria-checked'), 'false');
	assert.match((await waiting.tool('reply_in_chat', { roomId: room, messageId: last, text: 'Hi' })).refused, /turned off/);
	await row.screenshot({ path: `${shots}/3-off.png` });
	ok('the switch stops it at the next call');

	await page.setViewportSize({ width: 390, height: 844 });
	await row.scrollIntoViewIfNeeded();
	assert.equal(await fits(page), true);
	await page.setViewportSize({ width: 390, height: 1500 });
	await row.scrollIntoViewIfNeeded();
	await row.screenshot({ path: `${shots}/4-phone.png` });
	ok('the row fits a phone');

	assert.deepEqual(errors, []);
	console.log(JSON.stringify({ passed: passed.length, shots }));
} finally {
	await browser.close();
	server?.kill('SIGKILL');
}
