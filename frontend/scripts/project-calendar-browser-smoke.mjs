// A project's Calendar and My Planner: the cards of a project on the day they are due, by month, by week
// and as a list; a date changed by dragging, on the card, or by somebody else; and a person's own cards in
// My Planner, where nothing private goes the other way. It starts an empty server of its own.
// WABI_CALENDAR_PICTURES=<folder> only takes the pictures, which works on versions with the Schedule tab too.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { chromium } from 'playwright';
import { emptyServer } from './disposable-server.mjs';
import { openWorkspace, waitForAppShell } from './smoke-shell.mjs';

const server = await emptyServer();
const base = server.origin;
const picturesOnly = process.env.WABI_CALENDAR_PICTURES;
if (picturesOnly) await mkdir(picturesOnly, { recursive: true });
const shots = picturesOnly ?? await mkdtemp(`${process.env.WABI_SMOKE_SCREENSHOTS ?? tmpdir()}/project-calendar-`);
const passed = [];
const ok = (what) => { passed.push(what); console.log(`ok  ${what}`); };
async function api(path, token, body, method = body ? 'POST' : 'GET') {
	const response = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
	const data = await response.json().catch(() => null);
	assert(response.ok, `${path}: ${response.status} ${JSON.stringify(data)}`);
	return data;
}
const password = randomUUID();
const account = (name) => api('/api/auth/register', null, { username: name, handle: name.toLowerCase(), password });
const mina = await account('Mina'), theo = await account('Theo');
const makeProject = async (name) => { const made = await api('/api/channels', mina.accessToken, { name, channel_type: 'planning' }); return made.channelId ?? made.channel_id ?? made.id ?? made.channel?.channelId ?? made.channel?.id; };
const room = await makeProject('Market stall'), roof = await makeProject('Roof repair');
await api(`/api/channels/${room}/join`, theo.accessToken, {});

/** The days this check uses stay in the month on screen, whatever today is. */
const now = new Date();
const inMonth = (date) => new Date(now.getFullYear(), now.getMonth(), date, 12);
const fromToday = (days) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + days, 12);
const key = (day) => `${day.getFullYear()}-${day.getMonth()}-${day.getDate()}`;
const field = (day) => `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`;
const card = (title, day, fields = {}, channel = room) => api(`/api/projects/${channel}/tasks`, mina.accessToken, { operationId: randomUUID(), title, status: 'todo', priority: 'medium', ...(day ? { dueDateMillis: day.getTime() } : {}), ...fields });
const cards = async (channel = room) => (await api(`/api/projects/${channel}/tasks`, mina.accessToken)).tasks;
const saved = async (title) => (await cards()).find((item) => item.title === title);
async function until(what, test) {
	for (const end = Date.now() + 10_000; Date.now() < end; await new Promise((done) => setTimeout(done, 100))) if (await test()) return;
	assert.fail(what);
}

const [mine, his] = [{ assigneeUserId: mina.user.id }, { assigneeUserId: theo.user.id }];
await card('Print the new price list', fromToday(-1), { ...mine, priority: 'urgent' });
await card('Reserve our place at the market', inMonth(4), { ...his, status: 'done' });
await card('Order paper bags', inMonth(9), { ...mine, priority: 'high', notes: 'Two sizes.', checklist: [{ id: randomUUID(), title: 'Ask for samples', done: true }] });
await card('Paint the sign for the stall', inMonth(11), { ...his, status: 'in_progress' });
for (const title of ['Taste the soups', 'Label the jars', 'Pack the van', 'Borrow a folding table', 'Bake the bread']) await card(title, inMonth(18), title === 'Pack the van' ? mine : {});
await card('Market day', inMonth(20), { priority: 'high' });
await card('Count what is left', inMonth(23), mine);
await card('Try a herb bundle', null, { status: 'ideas' });
await card('Call the roofer', fromToday(1), mine, roof);
await card('Buy tiles', inMonth(16), mine, roof);

const browser = await chromium.launch({ executablePath: process.env.WABI_BROWSER_EXECUTABLE || undefined });
const errors = [];
const desktop = { width: 1440, height: 900 }, phone = { width: 390, height: 844 };
let page;
async function open(name, viewport, theme = 'wabi-ink') {
	// The account's own theme wins over the one this browser remembers.
	await api('/api/user/theme', (name === 'Mina' ? mina : theo).accessToken, { theme_id: theme, custom_theme: null, theme_ambient: null });
	const context = await browser.newContext({ viewport, hasTouch: viewport === phone, isMobile: viewport === phone, reducedMotion: 'reduce' });
	const tab = page = await context.newPage();
	tab.setDefaultTimeout(15_000);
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
		await tab.locator('.channel-sidebar-container').getByText('Market stall', { exact: true }).filter({ visible: true }).first().click();
		await tabs.waitFor({ timeout: 3000 }).catch(() => {});
	}
	await tabs.waitFor();
	// The people beside the project would cover part of it.
	if (viewport !== phone) {
		const beside = tab.locator('[data-panel-id][aria-pressed="true"]').first();
		await beside.waitFor({ timeout: 3000 }).catch(() => {});
		if (await beside.isVisible()) await beside.click();
		await tab.mouse.move(700, 130);
	}
	return tab;
}
const view = (tab, name) => tab.locator('.project-tabs').getByRole('button', { name, exact: true });
const calendar = (tab) => tab.locator('.pcal');
const cell = (tab, day) => calendar(tab).locator(`[data-day="${key(day)}"]`);
const pill = (where, title) => where.getByRole('button', { name: new RegExp(`^${title}, .*Open card$`) });
const span = (tab, name) => calendar(tab).getByRole('radio', { name, exact: true }).click();
const dialog = (tab) => tab.getByRole('dialog').filter({ has: tab.locator('#card-title') });
const planner = (tab) => openWorkspace(tab, { view: 'planner', label: 'My Planner' });
const settle = (tab) => tab.evaluate(async () => { await document.fonts.ready; await Promise.all(document.getAnimations().map((animation) => animation.finished.catch(() => {}))); });
const fits = async (tab, where) => assert.equal(await tab.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true, `${where} runs off the side`);
const shot = async (tab, name) => { await tab.waitForTimeout(400); await settle(tab); await tab.screenshot({ path: `${shots}/${name}.jpg`, type: 'jpeg', quality: 85 }); };

async function pictures(theme, look, viewport, width) {
	const tab = await open('Mina', viewport, theme);
	const isNew = await view(tab, 'Calendar').count() > 0;
	await view(tab, isNew ? 'Calendar' : 'Schedule').click();
	if (isNew) {
		await cell(tab, inMonth(18)).waitFor();
		if (viewport === phone) await cell(tab, inMonth(18)).click();
	} else await tab.getByText('Market day').first().waitFor();
	await fits(tab, `the calendar (${look}, ${width})`);
	await shot(tab, `calendar-${look}-${width}`);
	if (isNew) for (const name of ['Week', 'List']) {
		await span(tab, name);
		await fits(tab, `${name} (${look}, ${width})`);
		await shot(tab, `calendar-${name.toLowerCase()}-${look}-${width}`);
	}
	if (isNew) await span(tab, 'Month');
	await planner(tab);
	await tab.locator('.planner-surface .cal').waitFor();
	if (isNew) await tab.locator('.planner-surface').getByText('Order paper bags').first().waitFor();
	await fits(tab, `My Planner (${look}, ${width})`);
	await shot(tab, `planner-${look}-${width}`);
	await tab.context().close();
}

try {
	for (const [theme, look] of [['wabi-ink', 'dark'], ['light', 'light']]) for (const [viewport, width] of [[desktop, 'computer'], [phone, 'phone']]) await pictures(theme, look, viewport, width);
	ok('the calendar and My Planner fit at both widths, dark and light');

	if (!picturesOnly) {
		const mina1 = await open('Mina', desktop);
		const names = (await mina1.locator('.project-tabs button').allTextContents()).map((name) => name.trim());
		assert.deepEqual(names.slice(0, 2), ['Board', 'Calendar']);
		const board = mina1.locator('.shared-project-board');
		const switchBoard = (name) => board.getByRole('button', { name, exact: true });
		await board.locator('.board-lanes').waitFor();
		await switchBoard('Table').click();
		const table = board.locator('.planner-table');
		await board.getByRole('searchbox').fill('Order paper bags');
		await table.locator('.pick').filter({ hasText: 'Order paper bags' }).press('Enter');
		const inspector = mina1.locator('.inspect');
		await inspector.getByRole('heading', { name: 'Order paper bags' }).waitFor();
		await inspector.getByRole('button', { name: 'Open card' }).click();
		await dialog(mina1).waitFor();
		assert.equal(await dialog(mina1).locator('#card-title').inputValue(), 'Order paper bags');
		await mina1.keyboard.press('Escape');
		await dialog(mina1).waitFor({ state: 'detached' });
		await switchBoard('Timeline').click();
		await table.locator('th.today').waitFor();
		assert.equal(await table.locator('.pick').count(), 1);
		await switchBoard('Cards').click();
		await board.locator('.board-lanes').waitFor();
		ok('Board switches views, preserves the table filter and opens the selected saved card');
		await view(mina1, 'Calendar').click();
		await pill(cell(mina1, inMonth(9)), 'Order paper bags').waitFor();
		await pill(cell(mina1, inMonth(20)), 'Market day').waitFor();
		assert.equal(await calendar(mina1).getByText('Try a herb bundle').count(), 0);
		await calendar(mina1).getByRole('button', { name: '1 without a date' }).waitFor();
		await calendar(mina1).getByRole('button', { name: /^\d+ overdue$/ }).waitFor();
		ok('Calendar stands beside Board and shows each dated card on its day');

		// A full day says how many more, and opens.
		const full = cell(mina1, inMonth(18));
		const more = full.getByRole('button', { name: /more: show all 5 items/ });
		await more.waitFor();
		await more.click();
		const day = mina1.getByRole('dialog');
		for (const title of ['Taste the soups', 'Label the jars', 'Pack the van', 'Borrow a folding table', 'Bake the bread']) await pill(day, title).waitFor();
		await mina1.keyboard.press('Escape');
		await day.waitFor({ state: 'detached' });
		ok('a full day hides nothing for good: "+N more" lists it');

		// Drag, then Undo; the rest of the card stays.
		const before = await saved('Order paper bags');
		await pill(cell(mina1, inMonth(9)), 'Order paper bags').dragTo(cell(mina1, inMonth(12)));
		await pill(cell(mina1, inMonth(12)), 'Order paper bags').waitFor();
		const moved = await saved('Order paper bags');
		assert.equal(moved.dueDateMillis, inMonth(12).getTime());
		for (const name of ['title', 'status', 'priority', 'assigneeUserId', 'notes', 'checklist']) assert.deepEqual(moved[name], before[name], `moving changed ${name}`);
		await mina1.getByRole('button', { name: 'Undo', exact: true }).click();
		await pill(cell(mina1, inMonth(9)), 'Order paper bags').waitFor();
		assert.equal((await saved('Order paper bags')).dueDateMillis, before.dueDateMillis);
		ok('dragging a card to another day changes only its date, and Undo puts it back');

		// The card opens over the calendar.
		await pill(cell(mina1, inMonth(9)), 'Order paper bags').click();
		await dialog(mina1).waitFor();
		await dialog(mina1).locator('#card-due').fill(field(inMonth(10)));
		await dialog(mina1).getByRole('button', { name: 'Save card' }).click();
		await dialog(mina1).waitFor({ state: 'detached' });
		await pill(cell(mina1, inMonth(10)), 'Order paper bags').waitFor();
		await cell(mina1, inMonth(25)).hover();
		await cell(mina1, inMonth(25)).getByRole('button', { name: /^New card on/ }).click();
		assert.equal(await dialog(mina1).locator('#card-due').inputValue(), field(inMonth(25)));
		await dialog(mina1).locator('#card-title').fill('Write to the regulars');
		await dialog(mina1).getByRole('button', { name: 'Save card' }).click();
		await pill(cell(mina1, inMonth(25)), 'Write to the regulars').waitFor();
		ok('a card is changed over the calendar, and + on a day makes one for that day');

		// Somebody else's change, without a reload.
		const sign = await saved('Paint the sign for the stall');
		await api(`/api/projects/${room}/tasks/${sign.taskId}`, theo.accessToken, { expectedRevision: sign.revision, title: sign.title, description: sign.description, status: sign.status, priority: sign.priority, assigneeUserId: sign.assigneeUserId, dueDateMillis: inMonth(13).getTime() }, 'PUT');
		await pill(cell(mina1, inMonth(13)), 'Paint the sign for the stall').waitFor();
		ok('a date somebody else changes moves on the open calendar');

		// Keys: one stop, arrows move, Enter opens the day.
		await cell(mina1, inMonth(18)).focus();
		await mina1.keyboard.press('ArrowRight');
		await mina1.keyboard.press('ArrowRight');
		assert.equal(await mina1.evaluate(() => document.activeElement?.getAttribute('data-day')), key(inMonth(20)));
		await mina1.keyboard.press('Enter');
		await pill(mina1.getByRole('dialog'), 'Market day').waitFor();
		await mina1.keyboard.press('Escape');
		await span(mina1, 'Week');
		assert.equal(await calendar(mina1).locator('[data-day]').count(), 7);
		await pill(cell(mina1, inMonth(20)), 'Market day').waitFor();
		await span(mina1, 'List');
		await calendar(mina1).getByRole('button', { name: 'Try a herb bundle', exact: true }).waitFor();
		ok('the days work from the keyboard, a week keeps the day, and the list has what has no date');

		// My Planner: only my cards, from every project, and they are the project's.
		await planner(mina1);
		const own = mina1.locator('.planner-surface');
		for (const [title, project] of [['Order paper bags', 'Market stall'], ['Buy tiles', 'Roof repair']]) await own.locator('.cal-grid .cal-task').filter({ hasText: title }).filter({ hasText: project }).waitFor();
		assert.equal(await own.getByText('Paint the sign for the stall').count(), 0, "Theo's card is in Mina's Planner");
		await own.locator('.cal-grid').getByRole('button', { name: /^Order paper bags/ }).click();
		await dialog(mina1).locator('#card-due').fill(field(inMonth(9)));
		await dialog(mina1).getByRole('button', { name: 'Save card' }).click();
		await own.locator(`[data-day="${key(inMonth(9))}"]`).getByText('Order paper bags').waitFor();
		assert.equal((await saved('Order paper bags')).dueDateMillis, inMonth(9).getTime());
		await own.locator('.cal-grid').getByRole('checkbox', { name: /Order paper bags/ }).click();
		await until('ticking it off did not finish the card', async () => (await saved('Order paper bags')).status === 'done');
		await mina1.getByRole('button', { name: 'Undo', exact: true }).click();
		await until('Undo did not open the card again', async () => (await saved('Order paper bags')).status === 'todo');
		ok('my own cards of every project stand in My Planner, and changing one there changes the project');

		// The other way round nothing goes: a private event stays private, and no card is stored in the Planner.
		await mina1.getByRole('button', { name: 'New event', exact: true }).click();
		await mina1.getByPlaceholder('Event title', { exact: true }).fill('Dentist');
		await mina1.getByRole('button', { name: 'Create Event', exact: true }).click();
		await own.getByRole('button', { name: /^Dentist, / }).first().waitFor();
		const exported = mina1.waitForEvent('download');
		await mina1.getByRole('button', { name: 'Planner options' }).click();
		await mina1.getByRole('menuitem', { name: /Export JSON/ }).click();
		const text = await (await exported).createReadStream().then(async (stream) => { let all = ''; for await (const part of stream) all += part; return all; });
		assert(text.includes('Dentist') && !text.includes('Order paper bags'), 'the export holds a project card, or not my event');
		const theo1 = await open('Theo', desktop);
		await view(theo1, 'Calendar').click();
		await pill(calendar(theo1), 'Market day').waitFor();
		assert.equal(await theo1.getByText('Dentist').count(), 0, "Mina's private event is in the project");
		assert(!JSON.stringify(await cards()).includes('Dentist'));
		ok('a private event stays out of the project, and project cards stay out of the Planner’s own data');

		await mina1.bringToFront();
		await mina1.getByRole('button', { name: 'Planner options' }).click();
		await mina1.getByRole('menuitemcheckbox', { name: 'Show my project cards' }).click();
		await own.getByText('Buy tiles').first().waitFor({ state: 'detached' });
		await own.getByRole('button', { name: /^Dentist, / }).first().waitFor();
		ok('project cards can be switched off in My Planner');
	}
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
