// A project from a person's side: a card that waits for another, a question answered on Catch up, an
// AI's idea that only a person can agree to, and what changed since the last look. The AI is a real
// bot account that uses its own key. It starts an empty server of its own (disposable-server.mjs).
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { chromium } from 'playwright';
import { emptyServer } from './disposable-server.mjs';
import { waitForAppShell } from './smoke-shell.mjs';

const server = await emptyServer();
const base = server.origin;
const shots = await mkdtemp(`${process.env.WABI_SMOKE_SCREENSHOTS ?? tmpdir()}/project-workflow-`);
const passed = [];
const ok = (what) => { passed.push(what); console.log(`ok  ${what}`); };
async function ask(path, token, body, method = body ? 'POST' : 'GET', extra = {}) {
	const response = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: token } : {}), ...extra }, ...(body ? { body: JSON.stringify(body) } : {}) });
	return { status: response.status, data: await response.json().catch(() => null) };
}
async function api(...args) {
	const { status, data } = await ask(...args);
	assert(status >= 200 && status < 300, `${args[0]}: ${status} ${JSON.stringify(data)}`);
	return data;
}
const password = randomUUID();
const signUp = async (name) => `Bearer ${(await api('/api/auth/register', null, { username: name, handle: name, password })).accessToken}`;
const owner = await signUp('hana');
const milo = await signUp('milo');
const made = await api('/api/channels', owner, { name: 'New kitchen', channel_type: 'planning' });
const room = made.channelId ?? made.channel_id ?? made.id ?? made.channel?.channelId ?? made.channel?.id;
await api(`/api/channels/${room}/join`, milo, {});
const project = `/api/projects/${room}`;
const card = (title, more = {}, who = owner) => api(`${project}/tasks`, who, { operationId: randomUUID(), title, status: 'todo', priority: 'medium', ...more });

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
	const tabs = tab.locator('.project-tabs');
	for (let tries = 0; tries < 6 && !(await tabs.isVisible()); tries++) {
		const channels = tab.locator('.mobile-bottom-nav').getByRole('button', { name: 'Channels', exact: true });
		if (await channels.isVisible()) await channels.click();
		await tab.getByText('New kitchen', { exact: true }).filter({ visible: true }).first().click();
		await tabs.waitFor({ timeout: 3000 }).catch(() => {});
	}
	await tabs.waitFor();
	return tab;
}
const view = (tab, name) => tab.locator('.project-tabs').getByRole('button', { name, exact: true }).click();
const part = (tab, name) => tab.locator('.briefing section').filter({ has: tab.getByRole('heading', { name, exact: true }) }).last();
const fits = async (tab, what) => {
	const wide = await tab.locator(what).evaluate((node) => node.scrollWidth - node.clientWidth);
	assert(wide <= 1, `${what} is ${wide}px wider than its place`);
};
try {
	const tiles = await card('Order the tiles', { priority: 'high', assigneeUserId: null });
	const floor = await card('Lay the floor');
	const paint = await card('Paint the walls', { decision: { question: 'Which colour for the walls?', fallback: 'Plain white', deadlineMillis: null } });

	const hana = await open('hana');
	await hana.locator('.board-lanes').getByText('Lay the floor').first().click();
	const dialog = hana.getByRole('dialog').first();
	const waits = dialog.locator('.waits');
	await waits.scrollIntoViewIfNeeded();
	await waits.getByRole('button', { name: /Add a card to wait for/ }).click();
	await hana.getByRole('option', { name: /Order the tiles/ }).or(hana.getByRole('menuitemradio', { name: /Order the tiles/ })).first().click();
	await waits.locator('li').getByText('Order the tiles').waitFor();
	await hana.screenshot({ path: `${shots}/1-card-waits.png` });
	await dialog.getByRole('button', { name: 'Save card' }).click();
	await dialog.waitFor({ state: 'detached' });
	assert.deepEqual((await api(`${project}/tasks/${floor.taskId}`, owner)).stillWaitingOn, [tiles.taskId]);
	ok('a person sets in the card dialog what a card waits for');

	await view(hana, 'Catch up');
	await part(hana, 'Blocked').getByText('Lay the floor').waitFor();
	await part(hana, 'Blocked').getByText('First: Order the tiles').waitFor();
	const ready = part(hana, 'Ready to start');
	await ready.getByText('Order the tiles').waitFor();
	assert.equal(await ready.getByText('Lay the floor').count(), 0);
	assert.equal(await ready.getByText('Paint the walls').count(), 0);
	await hana.screenshot({ path: `${shots}/2-catch-up.png` });
	ok('Catch up shows what is stuck, what unlocks it, and only cards that can start');

	await hana.getByRole('button', { name: 'Answer: Which colour for the walls?' }).click();
	const form = hana.locator('.decision-form');
	await form.getByRole('button', { name: 'Use “Plain white”' }).click();
	assert.equal(await form.getByLabel('The answer').inputValue(), 'Plain white');
	await form.getByLabel('The answer').fill('Sage green');
	await form.getByLabel('Why').fill('It hides marks and suits the wood');
	await hana.screenshot({ path: `${shots}/3-answer.png` });
	await form.getByRole('button', { name: 'Save as agreed' }).click();
	await form.waitFor({ state: 'detached' });
	await part(hana, 'What changed').getByText('Which colour for the walls?').waitFor();
	assert.equal((await api(`${project}/tasks/${paint.taskId}`, owner)).decision ?? null, null);
	ok('an answer on Catch up is kept as a decision and the question leaves the card');

	// The AI: a bot account with its own key, let into this project by the owner.
	const proof = await api('/api/auth/stepup', owner, { password });
	const stepped = { 'X-Stepup-Token': proof.stepupToken ?? proof.stepup_token ?? proof.token };
	const bot = await api('/api/bot/create', owner, { username: 'helperai' }, 'POST', stepped);
	const botId = bot.botUserId;
	await api('/api/bot/project-access', owner, { botUserId: botId, channelId: room, allow: true }, 'POST', stepped);
	const key = `Bot ${bot.botToken}`;
	const idea = { operationId: randomUUID(), question: 'Who lays the floor?', answer: 'The tile shop', reason: 'Their price includes it', source: 'https://example.org/quote' };
	assert.equal((await ask(`${project}/decisions`, key, { ...idea, approve: true })).status, 403);
	const suggested = await api(`${project}/decisions`, key, idea);
	assert.equal((await ask(`${project}/decisions/${suggested.decisionId}/review`, key, { expectedRevision: 1, approve: true })).status, 403);
	assert.equal((await ask(`${project}/tasks/${floor.taskId}/claim`, key, { expectedRevision: (await api(`${project}/tasks/${floor.taskId}`, owner)).revision })).status, 403);
	const needs = part(hana, 'Needs a person');
	await needs.getByText('The tile shop').waitFor();
	await needs.getByText('Suggested by helperai (AI)', { exact: false }).waitFor();
	await hana.screenshot({ path: `${shots}/4-suggestion.png` });
	ok('an AI can suggest but not agree or start a blocked card, and its idea shows up without a reload');

	await needs.getByRole('button', { name: 'Agree: Who lays the floor?' }).click();
	await needs.getByText('No question is waiting.').waitFor();
	await view(hana, 'Decisions');
	const agreed = hana.locator('.decision[data-state="approved"]');
	await agreed.filter({ hasText: 'The tile shop' }).getByText('Agreed by hana', { exact: false }).waitFor();
	assert.equal(await agreed.count(), 2);
	assert.equal(await agreed.getByRole('link', { name: /Where it was discussed/ }).getAttribute('href'), 'https://example.org/quote');
	await agreed.filter({ hasText: 'Sage green' }).getByRole('button', { name: 'Change this decision' }).click();
	await form.getByLabel('The answer').fill('Warm white');
	await form.getByRole('button', { name: 'Save as agreed' }).click();
	await agreed.filter({ hasText: 'Warm white' }).waitFor();
	assert.equal(await agreed.filter({ hasText: 'Sage green' }).count(), 0);
	await hana.screenshot({ path: `${shots}/5-decisions.png` });
	await hana.getByRole('button', { name: /No longer or never 1/ }).click();
	await hana.locator('.decision[data-state="replaced"]').getByText('Sage green').waitFor();
	ok('agreed decisions keep who and why, and a changed one stays readable');

	// Somebody else, on a phone, sees what moved and opens a card from there.
	const now = await api(`${project}/tasks/${tiles.taskId}`, owner);
	await api(`${project}/tasks/${tiles.taskId}`, milo, { expectedRevision: now.revision, title: now.title, description: now.description, priority: now.priority, status: 'done' }, 'PUT');
	const phone = await open('milo', { width: 390, height: 844 });
	await view(phone, 'Catch up');
	await part(phone, 'Ready to start').getByText('Lay the floor').waitFor();
	const changed = part(phone, 'What changed');
	await changed.locator('.row').filter({ hasText: 'Order the tiles' }).getByText('finished', { exact: false }).waitFor();
	await fits(phone, '.briefing');
	await phone.screenshot({ path: `${shots}/6-phone.png`, fullPage: true });
	await part(phone, 'Ready to start').getByText('Lay the floor').click();
	await phone.getByRole('dialog').first().getByLabel('Title').waitFor();
	assert.equal(await phone.getByRole('dialog').first().getByLabel('Title').inputValue(), 'Lay the floor');
	ok('finishing a card unlocks the next one, and Catch up opens it, also on a phone');

	assert.deepEqual(errors, []);
	console.log(`${passed.length} checks passed; pictures in ${shots}`);
} catch (error) {
	await page?.screenshot({ path: `${shots}/failed.png` }).catch(() => {});
	console.error(`failed after: ${passed.at(-1) ?? 'nothing'}; pictures in ${shots}`);
	throw error;
} finally {
	await browser.close();
	await server.stop();
}
