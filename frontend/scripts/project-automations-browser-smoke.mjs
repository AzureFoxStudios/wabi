// Automations: a form made on the page makes a card when somebody else fills it in on a phone, a finished card
// makes the next one without anybody looking, and what an AI suggests does nothing until a person turns it on.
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
const shots = await mkdtemp(`${process.env.WABI_SMOKE_SCREENSHOTS ?? tmpdir()}/project-automations-`);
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
const fits = async (tab, what) => {
	const wide = await tab.locator(what).evaluate((node) => node.scrollWidth - node.clientWidth);
	assert(wide <= 1, `${what} is ${wide}px wider than its place`);
};
const cards = async () => (await api(`${project}/tasks`, owner)).tasks ?? [];
const waitFor = async (what, look, seconds = 75) => {
	for (let left = seconds; left > 0; left--) { const found = await look(); if (found) return found; await new Promise((done) => setTimeout(done, 1000)); }
	throw new Error(`waited in vain for ${what}`);
};
const pick = async (tab, control, option) => {
	await tab.locator('.rule-form').getByRole('button', { name: control }).click();
	await tab.getByRole('menuitemradio', { name: option }).filter({ visible: true }).first().click();
};
try {
	const proof = await api('/api/auth/stepup', owner, { password });
	const stepped = { 'X-Stepup-Token': proof.stepupToken ?? proof.stepup_token ?? proof.token };
	const bot = await api('/api/bot/create', owner, { username: 'helperai' }, 'POST', stepped);
	await api('/api/bot/project-access', owner, { botUserId: bot.botUserId, channelId: room, allow: true }, 'POST', stepped);
	const key = `Bot ${bot.botToken}`;
	const rule = (name, trigger, title, turnOn) => ({ operationId: randomUUID(), name, trigger, card: { title, description: '', priority: 'medium' }, turnOn });
	const refused = await ask(`${project}/automations`, key, rule('Sneaky', { kind: 'card_finished' }, 'No', true));
	assert.equal(refused.status, 403);
	await api(`${project}/automations`, key, rule('Clean up after painting', { kind: 'card_finished', titleHas: 'paint' }, 'Clean up: {title}', false));

	const hana = await open('hana');
	await view(hana, 'Automations');
	const place = hana.locator('.rules');
	const idea = place.locator('article').filter({ hasText: 'Clean up after painting' });
	await idea.getByText('It does nothing yet', { exact: false }).waitFor();
	await card('Paint the hall', { status: 'done' });
	await place.getByRole('button', { name: 'New automation' }).click();
	const form = place.locator('.rule-form');
	await form.getByLabel('Name', { exact: true }).fill('Something is broken');
	await pick(hana, 'When', /fills in a form/);
	await form.getByLabel('Questions, one on each line').fill('What is broken? *\nWhere is it?');
	await form.getByLabel('Title of the card').fill('Repair: {title}');
	await hana.screenshot({ path: `${shots}/1-new-automation.png` });
	await form.getByRole('button', { name: 'Save and turn on' }).click();
	const repair = place.locator('article').filter({ hasText: 'Something is broken' });
	await repair.getByText('Turned on by hana', { exact: false }).waitFor();
	ok('a person makes a form on the page');

	await idea.getByRole('button', { name: 'Turn on' }).click();
	await idea.getByRole('switch').waitFor();
	assert.equal(await idea.getByRole('switch').getAttribute('aria-checked'), 'true');

	const phone = await open('milo', { width: 390, height: 844 });
	await view(phone, 'Automations');
	await phone.locator('.rules article').filter({ hasText: 'Something is broken' }).getByRole('button', { name: 'Fill in' }).click();
	const fill = phone.locator('.rules .fill');
	await fill.getByLabel('What is broken? *').fill('The tap drips');
	await fill.getByLabel('Where is it?').fill('Kitchen');
	await fits(phone, '.rules');
	await phone.screenshot({ path: `${shots}/2-phone-form.png` });
	await fill.getByRole('button', { name: 'Send' }).click();
	await fill.waitFor({ state: 'detached' });
	const made = (await cards()).filter((one) => one.title === 'Repair: The tap drips');
	assert.equal(made.length, 1);
	assert.match(made[0].description, /Where is it\?[^]*Kitchen/);
	ok('somebody else fills it in on a phone, and one card is made');

	await card('Paint the kitchen', { status: 'done' });
	await waitFor('the card of the automation', async () => (await cards()).some((one) => one.title === 'Clean up: Paint the kitchen'));
	assert(!(await cards()).some((one) => one.title === 'Clean up: Paint the hall'), 'what was finished before it was turned on does not count');
	await view(hana, 'Board');
	await view(hana, 'Automations');
	await idea.getByRole('button', { name: 'made a card' }).waitFor();
	await hana.screenshot({ path: `${shots}/3-automations.png` });
	await idea.getByRole('button', { name: 'made a card' }).click();
	assert.equal(await hana.getByRole('dialog').first().getByLabel('Title').inputValue(), 'Clean up: Paint the kitchen');
	ok('an AI only suggests; once a person turned it on, a finished card makes the next one');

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
