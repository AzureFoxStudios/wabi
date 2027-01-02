// The owner's table of AIs, from empty to empty: connect one with +, watch it turn from "nobody signed
// in yet" to connected, set what it may do in each channel and rename it with …, end it with − and
// connect it again, and bring one along that was connected at an old address of the server. The real app
// in a real browser, a real (disposable) server and a small MCP client that signs in the way an AI app
// does and tries what it was given.
//
//   node scripts/ai-list-browser-smoke.mjs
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

const shots = await mkdtemp(`${process.env.WABI_E2E_SHOTS ?? tmpdir()}/wabi-ai-list-shots-`);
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
for (const [name, channel_type] of [['porch', 'text'], ['garden-news', 'announcement'], ['Seed plan', 'planning'], ['questions', 'forum'], ['how-to', 'wiki'], ['kitchen', 'text'], ['photos', 'gallery'], ['table', 'voice'], ['diary', 'text']]) {
	const made = await api('/api/channels', owner.accessToken, { name, channel_type });
	room[name] = made.channelId ?? made.channel_id ?? made.id ?? made.channel?.id;
	await api(`/api/channels/${room[name]}/join`, member.accessToken, {});
}
await api(`/api/server-center/ai-spaces/${room.diary}`, owner.accessToken, { mode: 'human' }, 'PUT');
const rights = async (bot) => Object.fromEntries((await api(`/api/bot/channel-access?botUserId=${bot}`, owner.accessToken)).channels.map((entry) => [entry.name, entry.rights]));

const browser = await chromium.launch({ headless: process.env.WABI_E2E_HEADFUL !== '1', executablePath: process.env.WABI_BROWSER_EXECUTABLE || undefined });
const errors = [];
const wide = { width: 1440, height: 1000 }, phone = { width: 390, height: 844 };
async function open(viewport) {
	const page = await (await browser.newContext({ viewport, deviceScaleFactor: 2, permissions: ['clipboard-read', 'clipboard-write'] })).newPage();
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
/** An AI app that opens the invite: its member signs in and presses Allow. */
async function connect(url, name) {
	const client = new AiAppClient(url), page = await open({ width: 900, height: 900 });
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
	return client;
}

const page = await signIn('gardener');
const admin = page.locator('.admin-center-stage'), table = page.locator('.ai-table'), question = page.getByRole('alertdialog');
const row = (name) => table.locator('li', { has: page.locator('strong', { hasText: new RegExp(`^${name}$`) }) });
const shot = (name) => page.screenshot({ path: `${shots}/${name}.png` });
/** Picks a right in one of the lists of the kit: a button that opens a menu. */
async function choose(name, right) {
	await table.getByRole('button', { name: new RegExp(`^${name}: `) }).click();
	await page.getByRole('menuitemradio', { name: right }).click();
}
/** A member asks for an AI elsewhere: the server says that something changed, and the table reads itself again. */
async function tableReadAgain() {
	const read = page.waitForResponse((response) => response.url().endsWith('/bot/ais'), { timeout: 5_000 });
	const { requestId } = await api('/api/bot/member-ai/request', member.accessToken, { username: 'passer-by' });
	await read;
	// The list of who asks is on the same page and heard it too.
	await page.getByRole('button', { name: 'Approve passer-by' }).waitFor({ timeout: 5_000 });
	await api('/api/bot/member-ai/withdraw', member.accessToken, { requestId });
	await page.getByRole('button', { name: 'Approve passer-by' }).waitFor({ state: 'detached', timeout: 5_000 });
	await page.waitForTimeout(300);
}
const answered = async (press, words) => { await press(); await question.waitFor(); if (words) await question.getByText(words).first().waitFor(); };

try {
	await page.getByRole('button', { name: 'Settings', exact: true }).first().click();
	const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
	await settings.getByRole('tablist').getByRole('tab', { name: 'Admin', exact: true }).click();
	await settings.locator('.admin-destination').first().click();
	await admin.waitFor();
	await admin.getByRole('navigation', { name: 'Server Center sections', exact: true }).getByRole('button', { name: 'AI and bots', exact: true }).click();
	await table.getByText('No AI and no bot yet.').waitFor();
	await shot('1-empty');

	// ---- + -------------------------------------------------------------------------------------
	const add = { async click() {
		await table.getByRole('button', { name: 'Add', exact: true }).click();
		await table.getByRole('button', { name: 'Connect an AI' }).click();
	} };
	await add.click();
	const form = table.locator('form');
	assert.equal(await form.getByLabel('Name').inputValue(), 'claude');
	await form.getByRole('button', { name: 'Codex', exact: true }).click();
	assert.equal(await form.getByLabel('Name').inputValue(), 'codex', 'the name goes with the app until somebody types one');
	await form.getByRole('button', { name: 'Claude', exact: true }).click();
	await form.locator('summary').click();
	await form.getByRole('button', { name: /^All/ }).waitFor();
	await shot('2-connect');
	// The table reads itself again below a form that is half filled in: everything typed and chosen stays.
	await form.getByLabel('Name').fill('scribe');
	await form.getByLabel('Your Wabi password').fill('half typ');
	await choose('#porch', 'Read only');
	await tableReadAgain();
	assert.deepEqual([await form.getByLabel('Name').inputValue(), await form.getByLabel('Your Wabi password').inputValue()], ['scribe', 'half typ']);
	await form.getByRole('button', { name: /^#porch: Read only/ }).waitFor();
	await form.getByRole('button', { name: 'Cancel' }).click();
	await add.click();
	assert.deepEqual([await form.getByLabel('Name').inputValue(), await form.getByLabel('Your Wabi password').inputValue()], ['claude', ''], 'a cancelled form keeps nothing');
	await form.getByLabel('Your Wabi password').fill('not it');
	await form.getByRole('button', { name: 'Create invite' }).click();
	await form.getByRole('alert').filter({ hasText: 'was not accepted' }).waitFor();
	await form.getByLabel('Your Wabi password').fill(password);
	await form.getByRole('button', { name: 'Create invite' }).click();
	await row('claude').getByText('Nobody is signed in').waitFor();
	await table.getByText('Human spaces were left out.').waitFor();
	const bot = (await api('/api/bot/ais', owner.accessToken)).ais[0].botUserId;
	// The announcement channel is read only until somebody picks it there; the human space is out.
	assert.deepEqual(await rights(bot), { porch: 'answer', 'garden-news': 'read', 'Seed plan': 'answer', questions: 'answer', 'how-to': 'answer', kitchen: 'answer', photos: 'answer', table: 'answer', ...(await generalIn(bot)) });
	await table.getByRole('button', { name: 'Copy invite' }).click();
	await table.getByRole('button', { name: 'Copied' }).waitFor();
	const invite = await page.evaluate(() => navigator.clipboard.readText());
	const url = invite.match(/https?:\/\/\S+\/mcp\/\S+/)[0];
	assert(!invite.includes('wbt_'), 'the invite holds a key');
	await shot('3-waiting');
	ok('+ connects an AI with one form; its row is there at once and says that nobody is signed in');

	// ---- It turns by itself ----------------------------------------------------------------------
	const claude = await connect(url, 'neighbour');
	assert((await claude.tool('list_rooms')).items.length >= 7);
	await row('claude').getByText('neighbour').first().waitFor({ timeout: 5_000 });
	await row('claude').getByText('Used this minute').waitFor();
	assert.equal(await row('claude').getByText('Nobody is signed in').count(), 0);
	ok('the row turns to connected by itself, with who signed in and when it was used');

	// ---- … : what it may do where ------------------------------------------------------------------
	await choose('#porch', 'Read only');
	await choose('#kitchen', 'Off');
	await choose('#garden-news', /^Can post/);
	await choose('#questions', /^Posts on its own/);
	// The table reads itself again while this is open: nothing that was chosen goes, and nothing is loaded twice.
	let asked = 0;
	const count = (request) => { if (request.url().includes('/bot/channel-access')) asked += 1; };
	page.on('request', count);
	await tableReadAgain();
	page.off('request', count);
	assert.equal(asked, 0, 'the open settings were loaded again');
	await shot('4-channels');
	const save = table.getByRole('button', { name: 'Save 4 changes' });
	await answered(() => save.click(), 'Letting an AI do more needs your password.');
	await question.locator('input[type="password"]').fill('not it');
	await page.keyboard.press('Enter');
	await question.getByText('That password is not right. Nothing was changed.').waitFor();
	assert.equal((await rights(bot)).kitchen, 'answer', 'a wrong password took something away');
	await question.locator('input[type="password"]').fill(password);
	await page.keyboard.press('Enter');
	await table.getByText('Saved.', { exact: true }).waitFor();
	const now = await rights(bot);
	assert.deepEqual([now.porch, now.kitchen, now['garden-news'], now.questions], ['read', undefined, 'answer', 'unasked']);
	await row('claude').getByText('1 read only').waitFor();
	const called = await api('/api/messages', member.accessToken, { channel_id: room.porch, content: '@claude are the beans up?' });
	const refused = (await claude.tool('reply_in_chat', { roomId: room.porch, messageId: called.id, text: 'Yes' })).refused;
	assert.match(refused, /You can read this room but not write in it/);
	assert.equal((await claude.tool('read_chat', { roomId: room.porch })).items.length, 1);
	assert.equal((await claude.tool('list_rooms')).items.find((item) => item.roomId === room.porch).readOnly, true);
	assert((await claude.tool('read_chat', { roomId: room.kitchen })).refused);
	ok(`channels: read only reads and does not write ("${refused}"), Off is closed, one password for all`);

	// Less needs no password.
	await choose('#questions', 'Read only');
	await table.getByRole('button', { name: 'Save 1 change' }).click();
	await table.getByText('Saved.', { exact: true }).waitFor();
	assert.equal((await rights(bot)).questions, 'read');
	// Unsaved choices are not lost without a question.
	await choose('#photos', 'Off');
	await answered(() => row('claude').getByRole('button', { name: 'Settings of claude' }).click(), 'What you changed is not saved yet.');
	await page.keyboard.press('Escape');
	await table.getByRole('button', { name: 'Undo' }).click();
	ok('taking away needs no password, and closing with unsaved changes asks first');

	// ---- The name, live in another window --------------------------------------------------------------
	const other = await signIn('neighbour');
	const name = table.getByRole('textbox', { name: 'Name' });
	await name.fill('gardener');
	await table.getByRole('button', { name: 'Rename' }).click();
	await table.getByRole('alert').first().waitFor();
	assert(await row('claude').count(), 'a name somebody has was taken');
	assert.equal((await api('/api/bot/ais', owner.accessToken)).ais[0].name, 'claude');
	await name.fill('herald');
	await table.getByRole('button', { name: 'Rename' }).click();
	await table.getByText('It is called herald now.').waitFor();
	await row('herald').waitFor();
	await table.getByText('@claude keeps working too.').waitFor();
	for (const mention of ['@herald', '@claude']) {
		const call = await api('/api/messages', member.accessToken, { channel_id: room['Seed plan'], content: `${mention} which seeds?` });
		assert(!(await claude.tool('reply_in_chat', { roomId: room['Seed plan'], messageId: call.id, text: 'Beans' })).refused, mention);
	}
	await shot('5-renamed');
	ok('renaming works at once, a taken name is refused, and the first name goes on calling it');

	// ---- Phone ------------------------------------------------------------------------------------------
	await resizeWindow(page, phone);
	await table.scrollIntoViewIfNeeded();
	await page.waitForTimeout(400);
	await noSideways(page, 'the table on a phone');
	await shot('6-phone-settings');
	await row('herald').getByRole('button', { name: 'Settings of herald' }).click();
	await table.locator('.settings').waitFor({ state: 'detached' });
	await shot('7-phone-table');
	const small = await table.locator('.ends button').evaluateAll((all) => all.filter((one) => one.getBoundingClientRect().height < 43).length);
	assert.equal(small, 0, 'a button too small for a thumb');
	await add.click();
	await noSideways(page, 'the form on a phone');
	await shot('8-phone-connect');
	await table.getByRole('button', { name: 'Cancel' }).click();
	await resizeWindow(page, wide);

	// ---- − and back ---------------------------------------------------------------------------------------
	const end = () => row('herald').getByRole('button', { name: 'Disconnect herald' }).click();
	await answered(end, 'What it wrote stays.');
	await page.waitForTimeout(300);
	await shot('9-disconnect');
	await page.keyboard.press('Escape');
	await question.waitFor({ state: 'detached' });
	assert.equal(await row('herald').count(), 1);
	await answered(end);
	await question.getByRole('button', { name: 'Disconnect', exact: true }).click();
	await table.getByText('herald is disconnected.').waitFor();
	await table.getByText('No AI and no bot yet.').waitFor();
	assert.equal((await claude.rpc('ping')).status, 404);
	assert.deepEqual((await api('/api/bot/ais', owner.accessToken)).ais, []);
	ok('− asks once, ends the sign-in at once and takes the row away');

	await add.click();
	await form.getByLabel('Name').fill('herald');
	await form.getByLabel('Your Wabi password').fill(password);
	await form.getByRole('button', { name: 'Create invite' }).click();
	await row('herald').getByText('Nobody is signed in').waitFor();
	const again = (await api('/api/bot/ais', owner.accessToken)).ais;
	assert.deepEqual(again.map((ai) => [ai.name, ai.botUserId]), [['herald', bot]]);
	ok('connected again under its name, it is the same account');

	// ---- A model on somebody's own computer ----------------------------------------------------------
	await add.click();
	await form.getByRole('button', { name: 'Other', exact: true }).click();
	await form.getByLabel('Name').fill('tiny');
	await form.getByLabel('Your Wabi password').fill(password);
	await form.getByRole('button', { name: 'Create invite' }).click();
	await row('tiny').getByText('Nobody is signed in').waitFor();
	await row('tiny').getByRole('checkbox', { name: 'For a small model that runs on a computer at home' }).check();
	await row('tiny').getByRole('button', { name: 'Copy invite' }).click();
	const address = (await page.evaluate(() => navigator.clipboard.readText())).match(/https?:\/\/\S+\/mcp\/\S+/)[0];
	assert.match(address, /\?short$/);
	await shot('10-small-model');
	const tiny = await connect(address, 'neighbour');
	assert.deepEqual((await tiny.rpc('tools/list')).result.tools.map((tool) => tool.name), ['look_up', 'cards', 'decisions', 'wiki', 'chat', 'new_card', 'set_status', 'say']);
	assert.match((await tiny.rpc('tools/call', { name: 'chat', arguments: { room: 'porch' } })).result.content[0].text, /^neighbour, .+: @claude are the beans up\?/);
	ok('an invite for a small model: the address says so, and the AI gets the short list');
	// ---- The server has another address now -----------------------------------------------------------
	// As if this AI had been connected while the server was at the old one.
	const proof = { 'X-Stepup-Token': (await api('/api/auth/stepup', owner.accessToken, { password })).stepupToken };
	const old = await api('/api/ai-connections/server', owner.accessToken, { app: 'codex', name: 'mover', origin: 'https://old.example' }, 'POST', proof);
	for (const [name, right] of [['garden-news', 'answer'], ['porch', 'read'], ['kitchen', 'unasked']]) await api('/api/bot/ais/rights', owner.accessToken, { botUserId: old.botUserId, channelId: room[name], rights: right }, 'POST', proof);
	const had = await rights(old.botUserId), here = new URL(base).host;
	await row('mover').getByText('Whole server · at old.example').waitFor();
	assert.equal(await row('tiny').getByText('old.example').count(), 0);
	await row('mover').getByRole('button', { name: 'Settings of mover' }).click();
	await table.getByText(`mover is connected at old.example, and you are at ${here}. If old.example is gone, move mover here.`).waitFor();
	await shot('11-old-address');
	await resizeWindow(page, phone);
	await page.waitForTimeout(400);
	await noSideways(page, 'an old address on a phone');
	await shot('12-phone-old-address');
	await resizeWindow(page, wide);
	// Its name typed at the new address moves nothing and says where it is.
	const typed = await fetch(`${base}/api/ai-connections/server`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${owner.accessToken}`, ...proof }, body: JSON.stringify({ app: 'codex', name: 'mover', origin: base }) });
	assert.match(`${typed.status} ${(await typed.json()).error}`, /^409 .*mover is connected at https:\/\/old\.example/);
	await answered(() => table.getByRole('button', { name: `Move it to ${here}` }).click(), 'signed out at once and needs the new invite');
	await page.waitForTimeout(300);
	await shot('13-move');
	await question.locator('input[type="password"]').fill('not it');
	await page.keyboard.press('Enter');
	await question.getByText('That password is not right. Nothing was changed.').waitFor();
	await question.locator('input[type="password"]').fill(password);
	await page.keyboard.press('Enter');
	await table.getByText(`mover is at ${here} now.`).waitFor();
	await shot('14-moved');
	assert.equal(await table.getByText('old.example').count(), 0);
	const moved = (await api('/api/bot/ais', owner.accessToken)).ais.find((ai) => ai.name === 'mover');
	assert.deepEqual([moved.botUserId, await rights(moved.botUserId)], [old.botUserId, had]);
	await row('mover').getByRole('button', { name: 'Copy invite' }).click();
	const fresh = (await page.evaluate(() => navigator.clipboard.readText())).match(/https?:\/\/\S+\/mcp\/\S+/)[0];
	assert(fresh.startsWith(`${base}/mcp/`) && !fresh.endsWith(old.id), fresh);
	const mover = await connect(fresh, 'neighbour');
	assert.equal((await mover.tool('list_rooms')).items.find((item) => item.roomId === room.porch).readOnly, true);
	await row('mover').getByText('neighbour').first().waitFor({ timeout: 5_000 });
	ok('an AI from the old address of this server moves here with its name and every right it had');

	await other.context().close();
	assert.deepEqual(errors, []);
	console.log(JSON.stringify({ passed: passed.length, shots }));
} catch (error) {
	await shot('failed').catch(() => {});
	console.error(`pictures: ${shots}`);
	throw error;
} finally {
	await browser.close();
	await server.stop();
}

/** A new server may have channels of its own. */
async function generalIn(bot) {
	const mine = Object.keys(room);
	return Object.fromEntries(Object.entries(await rights(bot)).filter(([name]) => !mine.includes(name)));
}
