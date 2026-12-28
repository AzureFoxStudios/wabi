// The owner's four choices about private chats, tried by two people in the real app: Anna at desktop
// width, Ben on a phone. Pins in a DM and a group, deleting a DM and opening it again, the direct file
// offer setting, and the switch for bots. It starts an empty server of its own (disposable-server.mjs),
// with made-up accounts, and the app that server serves: build the frontend and the server first.
//   node scripts/private-chat-choices-browser-smoke.mjs
// WABI_E2E_SHOTS names a folder for the pictures.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { io } from 'socket.io-client';
import { chromium } from 'playwright';
import { emptyServer } from './disposable-server.mjs';
import { openDmConversation, openDmHub, resizeWindow, waitForAppShell } from './smoke-shell.mjs';

const server = await emptyServer();
const base = server.origin;
const shots = await mkdtemp(`${process.env.WABI_E2E_SHOTS ?? tmpdir()}/wabi-private-chats-`);
const password = `${randomUUID()}Aa1!`;
const ok = (what) => console.log(`ok  ${what}`);
const sockets = [];

async function api(path, token, body, method = body ? 'POST' : 'GET', headers = {}, expected = 200) {
	const response = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: token.includes(' ') ? token : `Bearer ${token}` } : {}), ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) });
	const data = await response.json().catch(() => null);
	assert.equal(response.status, expected, `${method} ${path}: ${response.status} ${JSON.stringify(data)}`);
	return data;
}

/** A second connection of the same person, for what no button does. */
async function connect(account) {
	const socket = io(base, { reconnection: false, transports: ['websocket'], auth: { token: account.accessToken } });
	sockets.push(socket);
	const ready = heard(socket, 'init');
	socket.on('connect', () => { socket.emit('join', account.user.username); });
	const again = setInterval(() => socket.emit('join', account.user.username), 500);
	await ready.finally(() => clearInterval(again));
	return socket;
}
function heard(socket, name, matches = () => true) {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(`no ${name}`)), 30_000);
		socket.on(name, function listen(payload) {
			if (!matches(payload)) return;
			clearTimeout(timer); socket.off(name, listen); resolve(payload);
		});
	});
}

const browser = await chromium.launch({ executablePath: process.env.WABI_SMOKE_CHROMIUM_PATH || undefined });
async function openApp(account, phone, locale = 'en') {
	const context = await browser.newContext(phone ? { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 } : { viewport: { width: 1360, height: 860 }, deviceScaleFactor: 2 });
	await context.addInitScript(({ url, login, language }) => {
		const scope = encodeURIComponent(url);
		sessionStorage.setItem(`wabi_auth_token:${scope}`, login.accessToken);
		localStorage.setItem(`wabi_username:${scope}`, login.user.username);
		localStorage.setItem(`wabi_db_user_id:${scope}`, String(login.user.id));
		localStorage.setItem('notificationsEnabled', 'false');
		localStorage.setItem('wabi_locale', language);
	}, { url: base, login: account, language: locale });
	const page = await context.newPage();
	page.setDefaultTimeout(20_000);
	await page.goto(base, { waitUntil: 'domcontentloaded' });
	await waitForAppShell(page);
	return page;
}

const conversation = (page) => page.locator('.dm-conversation');
const text = (page, words) => conversation(page).getByText(words, { exact: true }).first();
async function say(page, words) {
	const box = conversation(page).locator('textarea').first();
	await box.fill(words);
	await box.press('Enter');
	await text(page, words).waitFor();
}
/** The page never scrolls sideways and this element fits the screen. */
async function fits(page, locator, what) {
	const box = await locator.boundingBox();
	const { width, scroll } = await page.evaluate(() => ({ width: innerWidth, scroll: document.documentElement.scrollWidth }));
	assert(box && box.x >= -1 && box.x + box.width <= width + 1 && scroll <= width + 1, `${what} does not fit ${width}px: ${JSON.stringify(box)} ${scroll}`);
}

try {
	assert.equal((await api('/api/setup/status')).setupRequired, true, 'this server already has an owner; use an empty one');
	const register = (username) => api('/api/auth/register', null, { username, handle: username, password });
	const owner = await register('gardener'), anna = await register('anna'), ben = await register('ben');
	const { stepupToken, token } = await api('/api/auth/stepup', owner.accessToken, { password });
	const bot = await api('/api/bot/create', owner.accessToken, { username: 'helper-bot' }, 'POST', { 'X-Stepup-Token': stepupToken ?? token });
	const id = (account) => `user-${account.user.id}`;

	const annaPage = await openApp(anna, false), benPage = await openApp(ben, true);
	const annaWire = await connect(anna);
	const make = async (event, payload, answer) => { const made = heard(annaWire, answer); annaWire.emit(event, payload); return (await made).channelId; };
	const dm = await make('create-dm', { targetUserId: id(ben) }, 'dm-created');
	for (const page of [annaPage, benPage]) await openDmConversation(page, dm);
	await say(annaPage, 'The old secret');
	await text(benPage, 'The old secret').waitFor();
	await say(benPage, 'An old answer');
	await text(annaPage, 'An old answer').waitFor();
	assert.match((await api(`/api/messages/${dm}`, anna.accessToken)).messages[0].content, /^wabi-e2ee-v1:/);
	ok('a new DM is encrypted (experimental) and both read it');

	// 23: either person pins the other's message.
	const message = annaPage.locator('.dm-conversation [data-message-id]').filter({ hasText: 'An old answer' }).first();
	await message.click({ button: 'right' });
	await annaPage.getByRole('menuitem', { name: 'Pin message', exact: true }).click();
	const pinned = async () => (await api(`/api/messages/${dm}`, ben.accessToken)).messages.filter((m) => m.is_pinned).length;
	for (const end = Date.now() + 10_000; Date.now() < end && await pinned() === 0;) await annaPage.waitForTimeout(100);
	assert.equal(await pinned(), 1);
	assert.equal(await annaPage.getByText('Only the server owner or an admin can pin messages').count(), 0);
	await annaPage.screenshot({ path: `${shots}/1-pinned-desktop.png` });
	ok('an ordinary person pins in a DM');

	// 24: Anna deletes; Ben keeps it.
	await openDmHub(annaPage);
	const row = (page) => page.locator(`.dm-hub-conversation[data-dm-channel-id="${dm}"], [data-dm-channel-id="${dm}"]`).first();
	// Deleting lives in the DMs side panel, in the menu of its rows.
	await annaPage.locator('.stub').filter({ hasText: 'DMs' }).click();
	const panelRow = annaPage.locator('.dm-row').filter({ hasText: 'ben' }).first();
	await panelRow.click({ button: 'right' });
	await annaPage.getByRole('menuitem', { name: 'Delete conversation' }).click();
	const dialog = annaPage.getByRole('alertdialog').or(annaPage.getByRole('dialog')).last();
	await dialog.getByText(/The other person keeps it until they delete it too\./).waitFor();
	await annaPage.screenshot({ path: `${shots}/2-delete-dialog.png` });
	await dialog.getByRole('button', { name: /delete/i }).last().click();
	await row(annaPage).waitFor({ state: 'detached' });
	await panelRow.waitFor({ state: 'detached' });
	assert.equal(await annaPage.getByText('The old secret').count(), 0);
	await text(benPage, 'The old secret').waitFor();
	await say(benPage, 'Are you there?');
	await annaPage.waitForTimeout(800);
	assert.equal(await row(annaPage).count(), 0, 'a new message brought it back');
	await annaPage.reload();
	await openDmHub(annaPage);
	await annaPage.waitForTimeout(800);
	assert.equal(await row(annaPage).count(), 0, 'a reload brought it back');
	ok('it is gone for her, also after a new message and a reload; he keeps it');

	await make('create-dm', { targetUserId: id(ben) }, 'dm-created');
	await openDmConversation(annaPage, dm);
	await text(annaPage, 'Are you there?').waitFor();
	for (const old of ['The old secret', 'An old answer']) assert.equal(await annaPage.getByText(old).count(), 0, `${old} came back`);
	await say(annaPage, 'Yes, again');
	await text(benPage, 'Yes, again').waitFor();
	await annaPage.screenshot({ path: `${shots}/3-reopened-desktop.png` });
	await benPage.screenshot({ path: `${shots}/3-other-person-phone.png` });
	ok('opened again it holds only what came after the delete');

	// Now he deletes it too, on the phone. She still has it; after her second delete it is erased for both.
	await openDmHub(benPage);
	await row(benPage).click({ button: 'right' });
	await benPage.getByRole('menuitem', { name: 'Open in side panel' }).click();
	await benPage.getByRole('button', { name: 'Conversation actions', exact: true }).last().waitFor();
	await benPage.screenshot({ path: `${shots}/3-side-panel-phone.png` });
	await benPage.getByRole('dialog').or(benPage.locator('.right-panel')).first().getByRole('button', { name: /actions|more/i }).first().click();
	await benPage.getByRole('menuitem', { name: 'Delete conversation' }).click();
	await benPage.getByRole('alertdialog').or(benPage.getByRole('dialog')).last().getByRole('button', { name: 'Delete conversation' }).click();
	await row(benPage).waitFor({ state: 'detached' });
	await text(annaPage, 'Yes, again').waitFor();
	assert.equal((await api(`/api/messages/${dm}`, anna.accessToken)).messages.length, 2);
	const gone = heard(annaWire, 'dm-deleted');
	annaWire.emit('delete-dm', { channelId: dm });
	await gone;
	await conversation(annaPage).waitFor({ state: 'detached' });
	await make('create-dm', { targetUserId: id(ben) }, 'dm-created');
	for (const account of [anna, ben]) assert.deepEqual((await api(`/api/messages/${dm}`, account.accessToken)).messages, []);
	await benPage.screenshot({ path: `${shots}/3-after-delete-phone.png` });
	await benPage.keyboard.press('Escape');
	ok('he deletes it on the phone and she keeps it; when both have, a new one starts empty');

	// 26: the switch, in a DM with a bot and in a group, live for the other person.
	const group = await make('create-group', { requestId: randomUUID(), groupName: 'Harvest', userIds: [id(ben), `user-${bot.botUserId}`] }, 'group-created');
	const note = { content: JSON.stringify({ title: 'Seeds', text: 'Peas' }) };
	for (const page of [annaPage, benPage]) await openDmConversation(page, group);
	await conversation(annaPage).locator('.dm-group-action').click();
	await conversation(benPage).getByRole('button', { name: 'Conversation actions', exact: true }).click();
	await benPage.getByRole('menuitem', { name: 'Group settings' }).click();
	const control = (page) => page.getByRole('switch', { name: 'Let bots change things in this chat' });
	for (const page of [annaPage, benPage]) {
		await control(page).scrollIntoViewIfNeeded();
		assert.equal(await control(page).getAttribute('aria-checked'), 'false');
	}
	await fits(benPage, control(benPage), 'the switch');
	await api(`/api/conversation-notes/${group}`, `Bot ${bot.botToken}`, note, 'POST', {}, 403);
	await control(annaPage).click();
	await benPage.locator('.bot-switch [role=switch][aria-checked=true]').waitFor();
	await annaPage.screenshot({ path: `${shots}/4-group-switch-desktop.png` });
	await benPage.screenshot({ path: `${shots}/4-group-switch-phone.png` });
	await control(benPage).click();
	await annaPage.locator('.bot-switch [role=switch][aria-checked=false]').waitFor();
	ok('group settings: one switches bots on, the other sees it at once and switches them off');

	const botDm = await make('create-dm', { targetUserId: `user-${bot.botUserId}` }, 'dm-created');
	await openDmConversation(annaPage, botDm);
	const tool = conversation(annaPage).locator('.dm-bots-action');
	await tool.getByText('Bots only read').waitFor();
	await tool.click();
	await tool.getByText('Bots may edit').waitFor();
	assert.deepEqual(await api(`/api/conversation-bot-workspace/${botDm}`, anna.accessToken), { allowed: true });
	await annaPage.screenshot({ path: `${shots}/5-dm-with-a-bot.png` });
	await openDmConversation(annaPage, dm);
	assert.equal(await tool.count(), 0, 'a DM without a bot has the switch');
	ok('a DM with a bot has the switch in its header, another DM does not');

	// 25: the setting, at desktop, phone and 320 px, in each language.
	const open = async (page) => {
		await page.evaluate(() => window.dispatchEvent(new CustomEvent('wabi:open-settings')));
		await page.locator('#settings-tab-privacy').click();
		await page.locator('#settings-parttab-files').click();
	};
	for (const [account, phone, language] of [[anna, false, 'en'], [ben, true, 'es'], [ben, true, 'th']]) {
		const page = await openApp(account, phone, language);
		await open(page);
		const choice = page.locator('.file-offers [role=radiogroup]');
		await choice.scrollIntoViewIfNeeded();
		await choice.locator('[role=radio][aria-checked=true]').waitFor();
		const options = choice.getByRole('radio');
		assert.equal(await options.count(), 3);
		await options.nth(2).click();
		await page.waitForTimeout(400);
		assert.deepEqual(await api('/api/file-offers/me', account.accessToken), { allowFrom: 'nobody' });
		await options.nth(2).press('ArrowLeft');
		await page.waitForTimeout(400);
		assert.deepEqual(await api('/api/file-offers/me', account.accessToken), { allowFrom: 'friends' });
		await fits(page, choice, 'the file offer choice');
		await page.screenshot({ path: `${shots}/6-file-offers-${language}.png` });
		if (phone) {
			await resizeWindow(page, { width: 320, height: 700 });
			await choice.scrollIntoViewIfNeeded();
			await fits(page, choice, 'the file offer choice');
			await page.screenshot({ path: `${shots}/6-file-offers-${language}-320.png` });
		}
		await page.context().close();
	}
	ok('the file offer choice works with mouse and keys, in three languages, down to 320 px');
	console.log(`pictures: ${shots}`);
} finally {
	for (const socket of sockets) socket.disconnect();
	await browser.close();
	await server.stop();
}
