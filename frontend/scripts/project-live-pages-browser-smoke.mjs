// Two people in one project, each in a browser of their own: what one writes appears for the other
// without a reload, new cards land in the stack at the board's edge, and the settings button works.
// It starts an empty server of its own (disposable-server.mjs).
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { chromium } from 'playwright';
import { emptyServer } from './disposable-server.mjs';
import { waitForAppShell } from './smoke-shell.mjs';

const server = await emptyServer();
const base = server.origin;
const shots = await mkdtemp(`${process.env.WABI_E2E_SHOTS ?? tmpdir()}/wabi-project-live-`);
const passed = [];
const ok = (what) => { passed.push(what); console.log(`ok  ${what}`); };
async function api(path, token, body, method = body ? 'POST' : 'GET') {
	const response = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
	const data = await response.json().catch(() => null);
	assert(response.ok, `${path}: ${response.status} ${JSON.stringify(data)}`);
	return data;
}
const password = randomUUID();
const owner = (await api('/api/auth/register', null, { username: 'gardener', handle: 'gardener', password })).accessToken;
const helper = (await api('/api/auth/register', null, { username: 'helper', handle: 'helper', password })).accessToken;
const made = await api('/api/channels', owner, { name: 'Garden club', channel_type: 'planning' });
const room = made.channelId ?? made.channel_id ?? made.id ?? made.channel?.channelId ?? made.channel?.id;
await api(`/api/channels/${room}/join`, helper, {});
const card = (title, token = owner) => api(`/api/projects/${room}/tasks`, token, { operationId: randomUUID(), title, status: 'todo', priority: 'medium' });

const browser = await chromium.launch({ executablePath: process.env.WABI_BROWSER_EXECUTABLE || undefined });
const errors = [];
let page;
async function open(name, viewport = { width: 1280, height: 860 }) {
	const context = await browser.newContext({ viewport });
	const tab = page = await context.newPage();
	tab.setDefaultTimeout(15000);
	tab.on('pageerror', (error) => errors.push(`${name}: ${error.message}`));
	await tab.goto(base);
	await tab.locator('input[autocomplete="username"]').first().fill(name);
	await tab.locator('input[type="password"]').first().fill(password);
	await tab.keyboard.press('Enter');
	await waitForAppShell(tab);
	await enter(tab);
	return tab;
}
async function enter(tab) {
	const tabs = tab.locator('.project-tabs');
	for (let tries = 0; tries < 6 && !(await tabs.isVisible()); tries++) {
		// On a phone the channel list is a page of its own.
		const channels = tab.locator('.mobile-bottom-nav').getByRole('button', { name: 'Channels', exact: true });
		if (await channels.isVisible()) await channels.click();
		await seen(tab, 'Garden club', { exact: true }).click();
		await tabs.waitFor({ timeout: 3000 }).catch(() => {});
	}
	await tabs.waitFor();
}
const view = (tab, name) => tab.locator('.project-tabs').getByRole('button', { name, exact: true }).click();
/** The text where a person can see it: lists keep hidden excerpts. */
const seen = (tab, text, options) => tab.getByText(text, options).filter({ visible: true }).first();
const tray = (tab) => tab.locator('.tray');
/** Watched for a while: something that comes back a moment later must fail too. */
async function staysAway(tab, what) {
	for (let i = 0; i < 15; i++) { assert.equal(await tray(tab).count(), 0, what); await tab.waitForTimeout(200); }
}
try {
	await card('Before anybody looked');
	const reader = await open('helper');
	const names = (await reader.locator('.project-tabs button').allTextContents()).map((name) => name.trim());
	assert.deepEqual(names, ['Board', 'Catch up', 'Decisions', 'Reviews', 'Workroom', 'Automations', 'Search', 'Schedule', 'Wiki', 'Forum', 'Gallery', 'Discussion']);
	ok('a project shows its eleven pages, and no Assistant or Connect AI');

	await reader.getByText('Before anybody looked').first().waitFor();
	await staysAway(reader, 'cards from before the first visit are not new');
	await card('Plant beans'); await card('Water the tomatoes');
	await tray(reader).waitFor();
	await reader.locator('.tray .position').filter({ hasText: '/ 2' }).waitFor();
	await reader.locator('.board-lanes').getByText('Water the tomatoes').waitFor();
	await reader.waitForTimeout(900);
	await reader.screenshot({ path: `${shots}/1-stack.png` });
	ok('cards somebody else makes land in the stack and on the board without a reload');

	const second = await reader.context().newPage();
	second.setDefaultTimeout(15000);
	second.on('pageerror', (error) => errors.push(`second tab: ${error.message}`));
	await second.goto(base); await waitForAppShell(second); await enter(second);
	await tray(second).waitFor();
	await tray(reader).hover();
	await reader.locator('.tray .dismiss').click();
	await tray(reader).waitFor({ state: 'detached' });
	await staysAway(reader, 'a dismissed stack came back');
	await second.reload(); await waitForAppShell(second); await enter(second);
	await second.getByText('Plant beans').first().waitFor();
	await staysAway(second, 'the second tab brought a dismissed stack back');
	await card('Buy compost');
	for (const tab of [reader, second]) await tab.locator('.tray .position').filter({ hasText: '/ 1' }).waitFor();
	await staysAwayFromOld(reader);
	await second.close();
	ok('dismissed cards stay away with two tabs open, and only the new card is shown');

	await view(reader, 'Forum');
	const thread = await api(`/api/forum/${room}/threads`, owner, { title: 'Soup night', body: 'Who brings onions?' });
	await seen(reader, 'Soup night').click();
	await seen(reader, 'Who brings onions?').waitFor();
	await api(`/api/forum/${room}/threads/${thread.thread_id}/posts`, owner, { body: 'I will bring salt' });
	await seen(reader, 'I will bring salt').waitFor();
	await reader.screenshot({ path: `${shots}/2-forum.png` });
	ok('a thread and an answer appear while the forum is open');

	await view(reader, 'Wiki');
	const wiki = await api(`/api/wiki/${room}/pages`, owner, { title: 'Soil', body: 'Clay at the north side' });
	await seen(reader, 'Soil', { exact: true }).click();
	await seen(reader, 'Clay at the north side').waitFor();
	await api(`/api/wiki/${room}/pages/${wiki.pageId}`, owner, { title: 'Soil', body: 'Sand at the south side', expectedUpdatedAtMicros: wiki.updatedAtMicros }, 'PUT');
	await seen(reader, 'Sand at the south side').waitFor();
	await reader.screenshot({ path: `${shots}/3-wiki.png` });
	ok('a page and its edit appear while the wiki is open');

	await view(reader, 'Gallery');
	await seen(reader, 'No works yet').waitFor();
	const boss = await open('gardener');
	await view(boss, 'Gallery');
	const choosing = boss.waitForEvent('filechooser');
	await boss.getByRole('button', { name: 'Upload', exact: true }).first().click();
	await (await choosing).setFiles({ name: 'harvest.png', mimeType: 'image/png', buffer: await reader.screenshot() });
	await boss.waitForTimeout(1000);
	const confirm = boss.getByRole('dialog').getByRole('button', { name: /upload|publish|add/i }).last();
	if (await confirm.isVisible()) await confirm.click();
	await reader.locator('.project-content img').first().waitFor();
	await seen(reader, 'No works yet').waitFor({ state: 'detached' });
	await reader.screenshot({ path: `${shots}/4-gallery.png` });
	ok('a picture somebody else uploads appears while the gallery is open');

	await boss.getByRole('button', { name: 'Project settings' }).click();
	const dialog = boss.getByRole('dialog').first();
	await dialog.getByRole('tab', { name: 'Permissions' }).click();
	await boss.screenshot({ path: `${shots}/5-settings.png` });
	await boss.keyboard.press('Escape');
	await dialog.waitFor({ state: 'detached' });
	ok('the settings button opens the settings of the project');

	await view(boss, 'Discussion');
	const field = boss.locator('.composer__input').first();
	await field.fill('See you on Sunday');
	await boss.keyboard.press('Enter');
	await seen(boss, 'See you on Sunday').waitFor();
	await view(reader, 'Discussion');
	await seen(reader, 'See you on Sunday').waitFor();
	assert.equal((await field.inputValue().catch(() => field.textContent()) ?? '').trim(), '');
	ok('a message is sent once and the field is empty again');

	const phone = await open('helper', { width: 390, height: 844 });
	await view(phone, 'Board');
	await card('Call the neighbour');
	await tray(phone).waitFor();
	await phone.waitForTimeout(900);
	assert.equal(await phone.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'the page is wider than the phone');
	await phone.screenshot({ path: `${shots}/6-phone.png` });
	ok('the stack fits on a phone');
	assert.deepEqual(errors, []);
	console.log(JSON.stringify({ passed: passed.length, shots }));
} catch (error) {
	await page?.screenshot({ path: `${shots}/failed.png` }).catch(() => {});
	for (const [index, context] of browser.contexts().entries()) await context.pages()[0]?.screenshot({ path: `${shots}/failed-${index}.png` }).catch(() => {});
	console.log(JSON.stringify({ passed: passed.length, shots, errors }));
	throw error;
} finally {
	await browser.close();
	await server.stop();
}

async function staysAwayFromOld(tab) {
	await tab.locator('.tray .deck').filter({ hasText: 'Buy compost' }).waitFor();
	assert.equal(await tab.locator('.tray .deck').getByText('Plant beans').count(), 0, 'a dismissed card is back in the stack');
}
