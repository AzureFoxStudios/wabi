// The review queue of a project: an AI brings a picture from before and one from after, says what it did
// not check, another AI advises, and only a person approves. The AIs are real bot accounts with their own
// keys. It starts an empty server of its own (disposable-server.mjs).
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { deflateSync, crc32 } from 'node:zlib';
import { chromium } from 'playwright';
import { emptyServer } from './disposable-server.mjs';
import { waitForAppShell } from './smoke-shell.mjs';

const server = await emptyServer();
const base = server.origin;
const shots = await mkdtemp(`${process.env.WABI_SMOKE_SCREENSHOTS ?? tmpdir()}/project-reviews-`);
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
import { view } from './project-view.mjs';
const fits = async (tab, what) => {
	const wide = await tab.locator(what).evaluate((node) => node.scrollWidth - node.clientWidth);
	assert(wide <= 1, `${what} is ${wide}px wider than its place`);
};
/** A plain picture, made here so the check needs no file: a wall in one colour with a window. */
function picture([r, g, b]) {
	const [width, height] = [320, 200];
	const rows = Buffer.alloc((width * 3 + 1) * height);
	for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
		const window = x > 110 && x < 210 && y > 50 && y < 130;
		rows.set(window ? [225, 236, 245] : [r, g, b], y * (width * 3 + 1) + 1 + x * 3);
	}
	const chunk = (type, data) => {
		const named = Buffer.concat([Buffer.from(type), data]);
		const [size, sum] = [Buffer.alloc(4), Buffer.alloc(4)];
		size.writeUInt32BE(data.length);
		sum.writeUInt32BE(crc32(named));
		return Buffer.concat([size, named, sum]);
	};
	const header = Buffer.alloc(13);
	header.writeUInt32BE(width, 0);
	header.writeUInt32BE(height, 4);
	header.set([8, 2, 0, 0, 0], 8);
	return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}
const file = (name, colour) => ({ name, mimeType: 'image/png', buffer: picture(colour) });
try {
	const hana = await open('hana');
	await view(hana, 'Reviews');
	await hana.getByText('No pending reviews').waitFor();
	await hana.getByRole('button', { name: 'Request review' }).click();
	const form = hana.locator('.review-form');
	await form.getByLabel('Review title').fill('Colour of the kitchen wall');
	await form.getByLabel('What changed? Where should reviewers focus?').fill('Sage green instead of plain white. Look at it next to the window.');
	await form.getByLabel('Original file').setInputFiles(file('white.png', [238, 236, 230]));
	await form.locator('li').getByText('white.png').waitFor();
	await form.getByLabel('Revised file').setInputFiles(file('sage.png', [150, 170, 140]));
	await form.locator('li').getByText('sage.png').waitFor();
	await form.getByLabel('URL or project path, e.g. plans/roof.txt:3-8').fill('plans/wall.txt@r2:3-8');
	await form.getByRole('button', { name: 'Add', exact: true }).click();
	await form.getByLabel('Passed checks').fill('Measured both walls');
	await form.getByLabel('Checks not run').fill('How it looks in the evening');
	await hana.screenshot({ path: `${shots}/1-ask.png` });
	await form.getByRole('button', { name: 'Request review' }).click();
	const row = hana.locator('.review').filter({ hasText: 'Colour of the kitchen wall' });
	await row.locator('.pair img').nth(1).waitFor();
	const drawn = await hana.waitForFunction(() => [...document.querySelectorAll('.review .pair img')].filter((image) => image.complete && image.naturalWidth === 320).length === 2).then(() => true);
	assert(drawn);
	await row.getByText('How it looks in the evening').waitFor();
	await row.getByText('not run').waitFor();
	await row.getByText('plans/wall.txt').waitFor();
	await hana.screenshot({ path: `${shots}/2-before-and-after.png` });
	ok('a person shows a picture from before and after, with what was and was not checked');

	// Two AIs: bot accounts with their own keys, let into this project by the owner.
	const proof = await api('/api/auth/stepup', owner, { password });
	const stepped = { 'X-Stepup-Token': proof.stepupToken ?? proof.stepup_token ?? proof.token };
	const ai = async (name) => {
		const bot = await api('/api/bot/create', owner, { username: name }, 'POST', stepped);
		await api('/api/bot/project-access', owner, { botUserId: bot.botUserId, channelId: room, allow: true }, 'POST', stepped);
		return `Bot ${bot.botToken}`;
	};
	const [maker, helper] = [await ai('makerai'), await ai('helperai')];
	const work = { title: 'Order list for the tiles', kind: 'document', summary: 'Added ten percent for breakage', items: [{ label: 'The list', role: 'reference', link: 'https://example.org/tiles' }], checks: [{ name: 'Added it up twice', result: 'passed' }, { name: 'Asked the shop', result: 'not_run' }] };
	const brought = await api(`${project}/reviews`, maker, { operationId: randomUUID(), ...work });
	const said = (who, revision, verdict, note) => ask(`${project}/reviews/${brought.reviewId}/verdicts`, who, { expectedRevision: revision, verdict, note });
	assert.equal((await said(maker, 1, 'approve', 'Mine')).status, 403);
	const advice = await said(helper, 1, 'approve', 'The sums are right');
	assert.deepEqual([advice.status, advice.data.state], [200, 'open']);
	const list = hana.locator('.review').filter({ hasText: 'Order list for the tiles' });
	await list.getByText('helperai (AI) recommends approval').waitFor();
	await hana.screenshot({ path: `${shots}/3-ai-advice.png` });
	ok("an AI cannot approve its own work, another AI's approval is only advice, and it shows without a reload");

	await list.getByRole('button', { name: 'Request changes' }).click();
	await list.getByText('Add a comment or describe the changes you need.').waitFor();
	await list.getByLabel('Your comment').fill('Please ask the shop first');
	await list.getByRole('button', { name: 'Request changes' }).click();
	await list.waitFor({ state: 'detached' });
	const now = (await api(`${project}/reviews`, owner)).reviews.find((one) => one.reviewId === brought.reviewId);
	assert.equal(now.state, 'changes_requested');
	await api(`${project}/reviews/${brought.reviewId}`, maker, { ...work, expectedRevision: now.revision, checks: [{ name: 'Asked the shop', result: 'passed' }] }, 'PUT');
	await list.getByText('Round 2').waitFor();
	await list.getByRole('button', { name: 'Approve' }).click();
	await list.waitFor({ state: 'detached' });
	await hana.getByRole('button', { name: /^Approved 1/ }).click();
	await list.getByText('hana approved').waitFor();
	await hana.screenshot({ path: `${shots}/4-approved.png` });
	ok('a person asks for changes, the AI brings it back, and the person approves the new round');

	const agreed = (await api(`${project}/reviews`, owner)).reviews.find((one) => one.reviewId === brought.reviewId);
	await api(`${project}/reviews/${brought.reviewId}/withdraw`, maker, { expectedRevision: agreed.revision, wentInWith: 'commit 1a2b3c4' });
	await hana.getByRole('button', { name: /^Closed 1/ }).click();
	await list.getByText('Went in with commit 1a2b3c4').waitFor();
	assert.equal(await list.getByRole('button', { name: 'Approve' }).count(), 0);
	await hana.screenshot({ path: `${shots}/5-went-in.png` });
	ok('the AI says with what the work went in, and nobody has to look any more');

	const phone = await open('milo', { width: 390, height: 844 });
	await view(phone, 'Catch up');
	await phone.locator('.briefing').getByText('Colour of the kitchen wall').click();
	await phone.locator('.review .pair img').first().waitFor();
	await fits(phone, '.reviews');
	await phone.screenshot({ path: `${shots}/6-phone.png` });
	ok('Catch up leads to what waits for a look, also on a phone');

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
