// The cards of a shared project and the form that opens from one: what a card says at a glance, that
// the form saves every field it shows, and that a card is still claimed, moved and dragged as before.
// It starts an empty server of its own (disposable-server.mjs).
// WABI_CARD_PICTURES=<folder> only takes the pictures, which works on older versions of the cards too.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { chromium } from 'playwright';
import { emptyServer } from './disposable-server.mjs';
import { waitForAppShell } from './smoke-shell.mjs';

const server = await emptyServer();
const base = server.origin;
const picturesOnly = process.env.WABI_CARD_PICTURES;
if (picturesOnly) await mkdir(picturesOnly, { recursive: true });
const shots = picturesOnly ?? await mkdtemp(`${process.env.WABI_E2E_SHOTS ?? tmpdir()}/wabi-project-card-`);
const ok = (what) => console.log(`ok  ${what}`);
async function api(path, token, body, method = body ? 'POST' : 'GET') {
	const response = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
	const data = await response.json().catch(() => null);
	assert(response.ok, `${path}: ${response.status} ${JSON.stringify(data)}`);
	return data;
}
const password = randomUUID();
const account = (name) => api('/api/auth/register', null, { username: name, handle: name.toLowerCase(), password });
const mina = await account('Mina'), theo = await account('Theo');
const made = await api('/api/channels', mina.accessToken, { name: 'Market stall', channel_type: 'planning' });
const room = made.channelId ?? made.channel_id ?? made.id ?? made.channel?.channelId ?? made.channel?.id;
await api(`/api/channels/${room}/join`, theo.accessToken, {});
const noon = (days) => { const day = new Date(); day.setHours(12, 0, 0, 0); day.setDate(day.getDate() + days); return day.getTime(); };
const step = (title, done = false) => ({ id: randomUUID(), title, done });
const card = async (fields) => (await api(`/api/projects/${room}/tasks`, mina.accessToken, { operationId: randomUUID(), status: 'todo', priority: 'medium', ...fields })).taskId;
const cards = async () => (await api(`/api/projects/${room}/tasks`, mina.accessToken)).tasks;
const saved = async (title) => (await cards()).find((item) => item.title === title);

await card({ title: 'Try a herb bundle for rainy days', status: 'ideas', priority: 'low' });
await card({ title: 'Ask the baker about sharing a table', status: 'ideas', description: 'Their bread and our jam sell better side by side.' });
await card({ title: 'Print the new price list', priority: 'urgent', dueDateMillis: noon(-2), assigneeUserId: mina.user.id, blockedReason: 'Waiting for the final soup prices' });
const bags = await card({ title: 'Order paper bags for Saturday', priority: 'high', dueDateMillis: noon(3), description: 'Two sizes. The small ones ran out before noon last time, so take twice as many as in autumn.' });
await card({ title: 'Borrow a second folding table' });
await card({
	title: 'Paint the sign for the stall', status: 'in_progress', dueDateMillis: noon(5), assigneeUserId: theo.user.id, humanEstimateMinutes: 150,
	description: 'The old sign is hard to read from the street. Large letters, our name first, and room for the opening hours below.',
	decision: { question: 'Green or cream for the background?', fallback: 'Cream', deadlineMillis: noon(1) },
	checklist: [step('Sand the board', true), step('Paint the background', true), step('Draw the letters'), step('Paint the letters'), step('Varnish both sides')],
	notes: 'The board and the brushes are in the shed. The varnish needs a dry day.', relatedTaskIds: [bags]
});
await card({ title: 'Write the welcome note', status: 'in_progress', assigneeUserId: mina.user.id, checklist: [step('First draft', true), step('Read it aloud', true), step('Theo reads it', true)] });
await card({ title: 'Reserve our place at the market', status: 'done', assigneeUserId: theo.user.id, description: 'Place 14, next to the fountain.' });
await card({ title: 'Count the jam jars', status: 'done', assigneeUserId: mina.user.id });

const browser = await chromium.launch({ headless: false, executablePath: process.env.WABI_BROWSER_EXECUTABLE || undefined });
const errors = [];
const desktop = { width: 1440, height: 900 }, phone = { width: 390, height: 844 };
const lane = (page, id) => page.locator(`.board-lanes [data-lane="${id}"]`);
const face = (page, title) => page.locator('.board-lanes .kanban-card').filter({ has: page.getByRole('button', { name: title, exact: true }) });
const dialog = (page) => page.getByRole('dialog').filter({ has: page.locator('#card-title') });
const settle = (page) => page.evaluate(async () => { await document.fonts.ready; await Promise.all(document.getAnimations().map((animation) => animation.finished.catch(() => {}))); });
/** `late`: the names come well after the cards, as on a slow line, and the first request for them is lost. */
async function open(name, viewport, theme = 'wabi-ink', late = false) {
	// The account's own theme wins over the one this browser remembers.
	await api('/api/user/theme', (name === 'Mina' ? mina : theo).accessToken, { theme_id: theme, custom_theme: null, theme_ambient: null });
	const context = await browser.newContext({ viewport, hasTouch: viewport === phone, isMobile: viewport === phone, reducedMotion: 'reduce', permissions: ['clipboard-read', 'clipboard-write'] });
	const page = await context.newPage();
	page.setDefaultTimeout(15_000);
	let lost = false;
	if (late) await page.route(/\/api\/(projects\/[^/]+\/members|users)$/, async (route) => {
		if (!lost && route.request().url().endsWith('/members')) { lost = true; return route.abort(); }
		await new Promise((resolve) => setTimeout(resolve, 1500)); await route.continue().catch(() => {});
	});
	page.on('pageerror', (error) => errors.push(`${name}: ${error.message}`));
	// The cards, not the overview above them.
	await page.addInitScript(() => localStorage.setItem('wabi:projectOverview', '0'));
	await page.goto(base);
	await page.locator('input[autocomplete="username"]').first().fill(name);
	await page.locator('input[type="password"]').first().fill(password);
	await page.keyboard.press('Enter');
	await waitForAppShell(page);
	const tabs = page.locator('.project-tabs');
	for (let tries = 0; tries < 6 && !(await tabs.isVisible()); tries++) {
		const channels = page.locator('.mobile-bottom-nav').getByRole('button', { name: 'Channels', exact: true });
		if (await channels.isVisible()) await channels.click();
		await page.locator('.channel-sidebar-container').getByText('Market stall', { exact: true }).filter({ visible: true }).first().click();
		await tabs.waitFor({ timeout: 3000 }).catch(() => {});
	}
	await face(page, 'Paint the sign for the stall').waitFor();
	// The people beside the board would cover half of the lanes.
	if (viewport !== phone) {
		const beside = page.locator('[data-panel-id][aria-pressed="true"]').first();
		await beside.waitFor({ timeout: 3000 }).catch(() => {});
		if (await beside.isVisible()) await beside.click();
		await page.mouse.move(700, 130);
	}
	return page;
}
const fits = async (page, where) => assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true, `${where} runs off the side`);
const shot = async (page, name) => { await settle(page); await page.screenshot({ path: `${shots}/${name}.jpg`, type: 'jpeg', quality: 82 }); };

async function pictures(theme, look, viewport, width) {
	const page = await open('Mina', viewport, theme);
	assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), theme);
	if (viewport === phone) await lane(page, 'in_progress').scrollIntoViewIfNeeded();
	await page.waitForTimeout(500);
	await fits(page, `the board (${look}, ${width})`);
	await shot(page, `card-${look}-${width}`);
	await face(page, 'Paint the sign for the stall').getByRole('button', { name: 'Paint the sign for the stall', exact: true }).click();
	await dialog(page).waitFor();
	await page.waitForTimeout(300);
	await fits(page, `the form (${look}, ${width})`);
	if (!picturesOnly) assert.equal(await dialog(page).locator('.base-modal__body').evaluate((body) => body.scrollWidth <= body.clientWidth), true, `the form scrolls sideways (${look}, ${width})`);
	await shot(page, `form-${look}-${width}`);
	await dialog(page).locator('.base-modal__body').evaluate((body) => { body.scrollTop = body.scrollHeight; });
	await shot(page, `form-end-${look}-${width}`);
	await page.context().close();
}

let page;
try {
	for (const [theme, look] of [['wabi-ink', 'dark'], ['light', 'light']]) for (const [viewport, width] of [[desktop, 'computer'], [phone, 'phone']]) await pictures(theme, look, viewport, width);
	ok('the cards and the form fit at both widths, dark and light');

	if (!picturesOnly) {
		page = await open('Mina', desktop, 'wabi-ink', true);
		const words = async (title) => (await face(page, title).innerText()).replace(/\s+/g, ' ');
		await face(page, 'Print the new price list').getByText('Mina').first().waitFor(); // the names come after the cards
		await face(page, 'Print the new price list').locator('.planner-avatar[style*="--disc"]').waitFor(); // and so do the colours of the faces
		const list = await words('Print the new price list');
		for (const said of ['Blocked Waiting for the final soup prices', 'Overdue', 'Urgent', 'Mina']) assert(list.includes(said), `${said}: ${list}`);
		const sign = await words('Paint the sign for the stall');
		for (const said of ['Needs a decision Green or cream for the background?', 'answer by', '2/5', '2.5h', 'Theo is working on this']) assert(sign.includes(said), `${said}: ${sign}`);
		assert((await words('Borrow a second folding table')).includes('Unassigned'));
		assert.equal(await face(page, 'Reserve our place at the market').locator('.card-signal, .claim-card').count(), 0);
		const described = await page.getByRole('button', { name: 'Print the new price list', exact: true }).evaluate((button) => button.getAttribute('aria-describedby').split(' ').map((id) => document.getElementById(id).textContent).join(' '));
		assert(described.includes('Blocked') && described.includes('Mina'), described);
		ok('a card says what blocks it, what it asks, how far it is and who has it');

		await face(page, 'Borrow a second folding table').getByRole('button', { name: 'Claim this task' }).click();
		await lane(page, 'in_progress').getByText('Borrow a second folding table').waitFor();
		assert((await words('Borrow a second folding table')).includes('Mina is working on this'));
		ok('a free card is claimed from its foot');

		// The form shows what is saved, and an unchanged save changes nothing.
		const before = await saved('Paint the sign for the stall');
		await page.getByRole('button', { name: 'Paint the sign for the stall', exact: true }).click();
		const form = dialog(page), field = (id) => form.locator(id);
		await form.waitFor();
		assert.equal(await field('#card-title').inputValue(), before.title);
		assert.equal(await field('#card-question').inputValue(), before.decision.question);
		await form.getByRole('button', { name: 'Save card' }).click();
		await form.waitFor({ state: 'detached' });
		const same = await saved(before.title);
		for (const key of ['title', 'description', 'status', 'priority', 'dueDateMillis', 'assigneeUserId', 'notes', 'checklist', 'relatedTaskIds', 'humanEstimateMinutes', 'blockedReason', 'decision']) assert.deepEqual(same[key], before[key], `an unchanged save changed ${key}`);
		ok('saving a card nobody changed keeps every field');

		// Every field, changed by hand.
		await page.getByRole('button', { name: 'Order paper bags for Saturday', exact: true }).click();
		await form.waitFor();
		await field('#card-title').fill('Order paper bags\nfor the market');
		assert.equal(await field('#card-title').inputValue(), 'Order paper bags for the market');
		const pick = async (control, choice) => {
			await form.getByRole('button', { name: new RegExp(`^${control}:`) }).click();
			await page.getByRole('menuitemradio', { name: choice }).click();
		};
		await pick('Status', 'Ideas'); await pick('Priority', 'Urgent'); await pick('Assignee', 'Theo');
		await field('#card-due').fill('2027-03-04');
		assert.equal(await field('#card-blocked').count(), 0);
		await form.getByRole('button', { name: 'Mark as blocked' }).click();
		assert.equal(await page.evaluate(() => document.activeElement.id), 'card-blocked');
		await page.keyboard.type('The shop is closed');
		await form.getByRole('button', { name: 'Ask for a decision' }).click();
		assert.equal(await page.evaluate(() => document.activeElement.id), 'card-question');
		await page.keyboard.type('Paper or cotton?');
		await field('#card-fallback').fill('Paper'); await field('#card-answer-by').fill('2027-03-01');
		await field('#card-description').fill('Ask for a sample first.');
		await form.getByRole('button', { name: 'Add step' }).click();
		await form.getByRole('textbox', { name: 'Checklist item 1' }).fill('Call the shop');
		await form.getByRole('checkbox', { name: 'Complete checklist item 1' }).check();
		await field('#card-notes').fill('They deliver on Fridays.');
		await field('#card-estimate').fill('0.5');
		await form.getByRole('button', { name: 'Link a card' }).click();
		await field('#card-find').fill('jam');
		await form.getByRole('button', { name: /^Count the jam jars/ }).click();
		await shot(page, 'form-filled');
		await form.getByRole('button', { name: 'Save card' }).click();
		await form.waitFor({ state: 'detached' });
		const bagsNow = await saved('Order paper bags for the market');
		const day = (millis) => { const at = new Date(millis); return [at.getFullYear(), at.getMonth() + 1, at.getDate()].join('-'); };
		assert.deepEqual(
			[bagsNow.status, bagsNow.priority, bagsNow.assigneeUserId, day(bagsNow.dueDateMillis), bagsNow.blockedReason, bagsNow.decision.question, bagsNow.decision.fallback, day(bagsNow.decision.deadlineMillis), bagsNow.description, bagsNow.checklist.map((item) => [item.title, item.done]), bagsNow.notes, bagsNow.humanEstimateMinutes, bagsNow.relatedTaskIds],
			['ideas', 'urgent', theo.user.id, '2027-3-4', 'The shop is closed', 'Paper or cotton?', 'Paper', '2027-3-1', 'Ask for a sample first.', [['Call the shop', true]], 'They deliver on Fridays.', 30, [(await saved('Count the jam jars')).taskId]]
		);
		ok('every field in the form is saved');

		await page.getByRole('button', { name: 'Order paper bags for the market', exact: true }).click();
		await form.getByRole('button', { name: 'No longer blocked' }).click();
		assert.equal(await page.evaluate(() => document.activeElement.id), 'card-add-blocked');
		await form.getByRole('button', { name: 'Take back the question' }).click();
		await field('#card-title').press('Enter');
		await form.waitFor({ state: 'detached' });
		const freed = await saved('Order paper bags for the market');
		assert.deepEqual([freed.blockedReason ?? null, freed.decision ?? null], [null, null]);
		ok('the obstacle and the question can be taken off again, and Enter in the title saves');

		await page.getByRole('button', { name: 'Print the new price list', exact: true }).click();
		const preview = form.getByRole('textbox', { name: 'Preview saved handoff' });
		await form.locator('summary', { hasText: 'Preview saved handoff' }).click();
		await preview.waitFor();
		await form.getByRole('button', { name: 'Copy handoff' }).click();
		await form.getByText('Saved handoff copied.').waitFor();
		assert.equal(await preview.isVisible(), true, 'the preview somebody opened stays open');
		assert.equal(JSON.parse(await page.evaluate(() => navigator.clipboard.readText())).blockedReason, 'Waiting for the final soup prices');
		await field('#card-notes').fill('Half a thought');
		await page.keyboard.press('Escape');
		const question = page.getByRole('alertdialog').or(page.getByRole('dialog')).filter({ hasText: 'Discard your changes to this card?' });
		await question.getByRole('button', { name: 'Discard' }).click();
		await form.waitFor({ state: 'detached' });
		assert.equal((await saved('Print the new price list')).notes, '');
		ok('the handoff is copied, and closing with changes asks first');

		// Keyboard and drag, as before.
		await page.getByRole('button', { name: 'Print the new price list', exact: true }).focus();
		await page.keyboard.press(']');
		await lane(page, 'in_progress').getByText('Print the new price list').waitFor();
		await page.waitForFunction(() => document.activeElement?.textContent?.trim() === 'Print the new price list');
		await page.keyboard.press('Enter');
		await form.waitFor();
		await page.keyboard.press('Escape');
		await form.waitFor({ state: 'detached' });
		await page.waitForFunction(() => document.activeElement?.textContent?.trim() === 'Print the new price list');
		await face(page, 'Print the new price list').dragTo(lane(page, 'done'));
		await lane(page, 'done').getByText('Print the new price list').waitFor();
		assert.equal((await saved('Print the new price list')).status, 'done');
		ok('a card moves with the keyboard and by dragging, and the focus comes back to it');

		await page.locator('.board-tools').getByRole('button', { name: 'New card' }).click();
		await form.waitFor();
		await shot(page, 'form-new');
		await page.keyboard.type('Sweep the floor');
		await form.getByRole('button', { name: 'Save card' }).click();
		await form.waitFor({ state: 'detached' });
		assert.equal((await saved('Sweep the floor')).status, 'todo');
		await page.locator('.tray').waitFor();
		ok('a new card is saved and lands in the stack');
	}
	assert.deepEqual(errors, []);
	console.log(JSON.stringify({ shots }));
} catch (error) {
	for (const [index, context] of browser.contexts().entries()) await context.pages()[0]?.screenshot({ path: `${shots}/failed-${index}.png` }).catch(() => {});
	console.log(JSON.stringify({ shots, errors }));
	throw error;
} finally {
	await browser.close();
	await server.stop();
}
