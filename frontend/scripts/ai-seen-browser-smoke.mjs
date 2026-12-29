// What people see while an AI has their message: "is reading", "has nothing to add", its answer, or
// that no answer came. The real app in a real browser, a real (disposable) server and a small scripted
// client that signs in through the whole-server invite, in a room, a forum thread and a private chat.
//
//   node scripts/ai-seen-browser-smoke.mjs
//
// It starts an empty server of its own (disposable-server.mjs). WABI_E2E_URL names another one, which
// must be empty too: this makes its owner account. Never point it at a server in use.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { chromium } from 'playwright';
import { AiAppClient } from './ai-app-client.mjs';
import { emptyServer } from './disposable-server.mjs';
import { waitForAppShell } from './smoke-shell.mjs';

const shots = await mkdtemp(`${process.env.WABI_E2E_SHOTS ?? tmpdir()}/wabi-ai-seen-shots-`);
const server = await emptyServer();
const base = server.origin;
const ok = (what) => console.log(`ok  ${what}`);
async function api(path, token, body, headers = {}) {
	const response = await fetch(base + path, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) });
	const data = await response.json().catch(() => null);
	assert(response.ok, `${path}: ${response.status} ${JSON.stringify(data)}`);
	return data;
}
assert.equal((await api('/api/setup/status')).setupRequired, true, 'this server already has an owner; use an empty one');
const password = randomUUID();
const register = (name) => api('/api/auth/register', null, { username: name, handle: name, password });
const owner = await register('gardener'), helper = await register('helper');
const room = async (name, channel_type) => {
	const made = await api('/api/channels', owner.accessToken, { name, channel_type });
	const id = made.channelId ?? made.channel_id ?? made.id ?? made.channel?.id;
	await api(`/api/channels/${id}/join`, helper.accessToken, {});
	return id;
};
const kitchen = await room('Kitchen', 'text'), recipes = await room('Recipes', 'forum');

const browser = await chromium.launch({ headless: process.env.WABI_E2E_HEADFUL !== '1', executablePath: process.env.WABI_BROWSER_EXECUTABLE || undefined });
const errors = [];
async function open(viewport) {
	const page = await (await browser.newContext({ viewport, deviceScaleFactor: 2 })).newPage();
	page.setDefaultTimeout(20_000);
	page.on('pageerror', (error) => errors.push(error.message));
	return page;
}
/** The owner's invite, and the helper's AI signed in with it. */
async function connect() {
	const proof = { 'X-Stepup-Token': (await api('/api/auth/stepup', owner.accessToken, { password })).stepupToken };
	const invite = await api('/api/ai-connections/server', owner.accessToken, { app: 'codex', origin: base }, proof);
	for (const channelId of [kitchen, recipes]) await api('/api/bot/channel-access', owner.accessToken, { botUserId: invite.botUserId, channelId, allow: true }, proof);
	const client = new AiAppClient(invite.url), page = await open({ width: 900, height: 900 });
	const start = await client.start();
	await page.route(`${client.back}*`, (route) => route.fulfill({ body: 'back' }));
	await page.goto(start);
	await page.locator('#ai-name').fill('helper');
	await page.locator('#ai-password').fill(password);
	await page.getByRole('button', { name: 'Sign in' }).click();
	await page.getByRole('button', { name: 'Allow', exact: true }).click();
	await page.waitForURL(/45997\/callback\?code=/);
	await client.finish(page.url());
	await page.context().close();
	return Object.assign(client, { botUserId: invite.botUserId });
}

let page, phone;
const picture = (name, of = page) => of.screenshot({ path: `${shots}/${name}.png` });
try {
	const ai = await connect();
	const tool = async (name, args) => { const answer = await ai.tool(name, args); assert(!answer.refused, `${name}: ${answer.refused}`); return answer; };
	const place = (id, kind = 'channel') => `${base}/?wabiNav=${kind}&channelId=${encodeURIComponent(id)}`;
	const signIn = async (who, name) => {
		await who.goto(base);
		await who.locator('input[autocomplete="username"]').first().fill(name);
		await who.locator('input[type="password"]').first().fill(password);
		await who.keyboard.press('Enter');
		await waitForAppShell(who, { timeout: 60_000 });
	};
	page = await open({ width: 1200, height: 800 });
	phone = await open({ width: 390, height: 800 });
	await signIn(page, 'helper');
	await signIn(phone, 'gardener');
	await page.goto(place(kitchen));
	await phone.goto(place(kitchen));
	const line = (of, text) => of.locator('.ai-seen').filter({ hasText: text });
	const gone = (of) => of.locator('.ai-seen').waitFor({ state: 'detached' });
	const field = page.locator('.composer__field textarea').first();
	const say = async (text) => { await field.fill(text); await field.press('Enter'); await page.locator('.ml-stream').getByText(text).first().waitFor(); };
	/** Looks as an AI does, until the message is there. */
	const look = async (text) => {
		for (let tries = 0; tries < 40; tries += 1) {
			const found = (await tool('read_chat', { roomId: kitchen, limit: 10 })).items.find((item) => item.text?.includes(text));
			if (found) return found.messageId;
			await new Promise((resolve) => setTimeout(resolve, 250));
		}
		throw new Error(`the AI never saw: ${text}`);
	};
	const height = () => page.locator('.stream-typing').first().evaluate((node) => node.getBoundingClientRect().height);

	await field.waitFor();
	await say('Nice weather today');
	// The line is not kept for who opens the room later, just as "is typing": so be there first.
	await phone.locator('.ml-stream').getByText('Nice weather today').first().waitFor();
	await look('Nice weather');
	const empty = await height();
	assert.equal(await page.locator('.ai-seen').count(), 0, 'an AI that looks in on people is not shown');
	await say('@codex which soup today?');
	const soup = await look('which soup');
	await line(page, 'codex is reading').waitFor();
	await line(phone, 'codex is reading').waitFor();
	assert.equal(await height(), empty, 'the messages do not move when the line comes');
	await picture('1-reading'); await picture('1-reading-phone', phone);
	ok('everybody in the room sees that the AI reads what called it');

	await tool('nothing_to_add', { roomId: kitchen, messageId: soup });
	await line(page, 'codex read it and has nothing to add').waitFor();
	await picture('2-nothing');
	await page.locator('.ai-seen').waitFor({ state: 'detached', timeout: 40_000 });
	ok('and that it has nothing to add, for a short while');

	await say('@codex and the bread?');
	const bread = await look('the bread');
	await line(page, 'codex is reading').waitFor();
	await tool('reply_in_chat', { roomId: kitchen, messageId: bread, text: 'Rye, from this morning.' });
	await page.getByText('Rye, from this morning.').first().waitFor();
	await gone(page);
	ok('its answer takes the line away');

	await say('@codex are you there?');
	await page.locator('.ai-seen').filter({ hasText: 'No answer from codex yet' }).waitFor({ timeout: 80_000 });
	assert.equal(await phone.locator('.ai-seen').count(), 0, 'only the one who asked hears that');
	await picture('3-silent');
	const there = await look('are you there');
	await line(page, 'codex is reading').waitFor();
	await tool('reply_in_chat', { roomId: kitchen, messageId: there, text: 'Back now.' });
	await gone(page); await gone(phone);
	ok('after a minute without a sign the one who asked is told, until the AI does look');

	const thread = await api(`/api/forum/${recipes}/threads`, helper.accessToken, { title: 'Bean soup', body: 'What goes in it?' });
	await page.goto(place(recipes));
	await page.locator('.forum-post-list').getByText('Bean soup').first().click();
	await page.locator('.forum-article-body').getByText('What goes in it?').waitFor();
	await tool('read_thread', { roomId: recipes, threadId: thread.thread_id });
	await line(page, 'codex is reading').waitFor();
	await picture('4-thread');
	await tool('post_in_thread', { roomId: recipes, threadId: thread.thread_id, body: 'Beans, onion, salt.' });
	await page.locator('.forum-replies').getByText('Beans, onion, salt.').waitFor({ timeout: 60_000 });
	await gone(page);
	ok('the same in a forum thread');

	await tool('message_my_person', { text: 'The soup is ready.' });
	const pair = [`user-${helper.user.id}`, `user-${ai.botUserId}`].map((id) => id.replace('user-user-', 'user-')).sort();
	await page.goto(place(`dm-${pair.join('-')}`, 'dm'));
	await page.getByText('The soup is ready.').first().waitFor();
	const answer = page.locator('.composer__field textarea').last();
	await answer.fill('Save me a bowl, please'); await answer.press('Enter');
	await page.getByText('Save me a bowl, please').first().waitFor();
	for (let tries = 0; tries < 20 && !(await tool('read_my_private_chat', { limit: 3 })).items.some((item) => item.text?.includes('a bowl')); tries += 1) await new Promise((resolve) => setTimeout(resolve, 250));
	await line(page, 'codex is reading').waitFor();
	await picture('5-private');
	assert.equal(await phone.locator('.ai-seen').count(), 0);
	ok('and in the private chat with the AI, where nobody else sees it');
	assert.deepEqual(errors, []);
	console.log(`ALL PASSED. Pictures: ${shots}`);
} catch (error) {
	if (page) await picture('failed').catch(() => {});
	if (phone) await picture('failed-phone', phone).catch(() => {});
	console.log(`Pictures: ${shots}`, errors);
	throw error;
} finally {
	await browser.close();
	await server.stop();
}
