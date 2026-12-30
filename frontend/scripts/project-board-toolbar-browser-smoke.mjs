// The toolbar over a project's Board: two rows on a computer, nothing off the side on a phone, and everything
// in it works in the Table and the Timeline: words, groups, the week, the keyboard, the card's details.
// It starts an empty server of its own.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { chromium } from 'playwright';
import { emptyServer } from './disposable-server.mjs';
import { waitForAppShell } from './smoke-shell.mjs';

const server = await emptyServer();
const base = server.origin;
const shots = await mkdtemp(`${process.env.WABI_SMOKE_SCREENSHOTS ?? tmpdir()}/project-toolbar-`);
const passed = [];
const ok = (what) => { passed.push(what); console.log(`ok  ${what}`); };
async function api(path, token, body, method = 'POST') {
	for (;;) {
		const response = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
		if (response.status === 429) { await new Promise((done) => setTimeout(done, 1500)); continue; }
		const data = await response.json().catch(() => null);
		assert(response.ok, `${path}: ${response.status} ${JSON.stringify(data)}`);
		return data;
	}
}
const password = randomUUID();
const mina = await api('/api/auth/register', null, { username: 'Mina', handle: 'mina', password });
const made = await api('/api/channels', mina.accessToken, { name: 'Market stall', channel_type: 'planning' });
const room = made.channelId ?? made.channel_id ?? made.id ?? made.channel?.channelId ?? made.channel?.id;
const now = new Date();
const day = (offset) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset, 12).getTime();
const mine = { assigneeUserId: mina.user.id };
const make = (title, status, priority, fields = {}) => api(`/api/projects/${room}/tasks`, mina.accessToken, { operationId: randomUUID(), title, status, priority, ...fields });
const bags = await make('Order paper bags', 'todo', 'high', { ...mine, dueDateMillis: day(0) });
await make('Paint the sign', 'in_progress', 'medium', { ...mine, dueDateMillis: day(7) });
await make('Pack the van', 'todo', 'urgent');
await make('Reserve our place', 'done', 'low', { dueDateMillis: day(-9) });
await make('Try a herb bundle', 'ideas', 'low');
await make('Rent a tent', 'scrapped', 'low');
for (let n = 1; n <= 12; n++) await make(`Label jar ${n}`, n % 2 ? 'todo' : 'done', 'medium');

const browser = await chromium.launch({ executablePath: process.env.WABI_BROWSER_EXECUTABLE || undefined });
const errors = [];
let page;
async function open(width, height, { panel = false } = {}) {
	const phone = width < 600;
	const context = await browser.newContext({ viewport: { width, height }, hasTouch: phone, isMobile: phone, reducedMotion: 'reduce' });
	page = await context.newPage();
	page.setDefaultTimeout(10_000);
	page.on('pageerror', (error) => errors.push(`${width}: ${error.message}`));
	await page.goto(base);
	await page.locator('input[autocomplete="username"]').first().fill('Mina');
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
	await page.locator('.board-tools').waitFor();
	if (!phone && !panel) {
		const beside = page.locator('[data-panel-id][aria-pressed="true"]').first();
		await beside.waitFor({ timeout: 3000 }).catch(() => {});
		if (await beside.isVisible()) await beside.click();
	}
	return page.locator('.shared-project-board');
}
const key = (board, name) => board.getByRole('button', { name, exact: true });
const chip = (board, name) => board.getByRole('group', { name: 'Show', exact: true }).getByRole('button', { name: new RegExp(`^${name}`) });
const rows = (board) => board.locator('.pick > span').allTextContents();
const until = async (what, test) => { for (const end = Date.now() + 5000; Date.now() < end; await page.waitForTimeout(50)) if (await test()) return; assert.fail(what); };
/** How tall the toolbar is, and what in it runs off the side. */
const size = (board) => board.evaluate((node) => {
	const content = node.querySelector('.split, .board-lanes').getBoundingClientRect(), box = node.getBoundingClientRect();
	const controls = [...node.querySelectorAll('button, input, .legend')].filter((item) => !item.closest('.split, .board-lanes'));
	return {
		height: Math.round(content.top - box.top),
		off: controls.filter((item) => { const at = item.getBoundingClientRect(); return at.right > box.right || at.left < box.left || (item.matches('.legend') && item.scrollWidth > item.clientWidth + 1); }).map((item) => item.textContent.trim() || item.className),
		page: document.documentElement.scrollWidth - innerWidth
	};
});

try {
	for (const [width, height, panel, most] of [[1440, 900, false, 90], [1440, 900, true, 90], [1104, 800, false, 90], [390, 844, false, 260]]) {
		const board = await open(width, height, { panel });
		for (const name of ['Cards', 'Table', 'Timeline']) {
			await key(board, name).click();
			const overview = key(board, 'Overview');
			if (await overview.getAttribute('aria-pressed') === 'true') await overview.click();
			await board.locator(name === 'Cards' ? '.board-lanes' : '.planner-table').waitFor();
			const at = await size(board);
			assert.deepEqual([at.off, at.page], [[], 0], `${name} at ${width} runs off the side`);
			assert(at.height <= most, `${name} at ${width}${panel ? ' beside a panel' : ''}: the toolbar is ${at.height}px`);
			for (const control of ['Overview', /^Set aside/, 'Refresh board', 'New card', 'Group by color', /^Color by/]) await board.getByRole('button', { name: control, exact: true }).first().waitFor();
			await page.screenshot({ path: `${shots}/${name.toLowerCase()}-${width}${panel ? '-panel' : ''}.png` });
		}
		await page.context().close();
	}
	ok('two rows beside a panel and without, nothing off the side on a phone, every control there');

	const board = await open(1440, 900);
	const find = board.getByRole('searchbox', { name: 'Filter tasks' });
	const table = board.locator('.planner-table');
	assert.equal(await find.count(), 0);
	await key(board, 'Table').click();
	assert.equal((await rows(board)).length, 17);
	await find.fill('  PAPER ');
	await until('the words do not filter', async () => (await rows(board)).join() === 'Order paper bags');
	await board.getByText('1/17', { exact: true }).waitFor();
	await find.fill('label');
	await chip(board, 'Done').click();
	await until('words and group do not work together', async () => (await rows(board)).length === 6);
	assert.equal(await chip(board, 'Done').getAttribute('aria-pressed'), 'true');
	await key(board, 'Timeline').click();
	assert.equal((await rows(board)).length, 6);
	assert.equal(await find.inputValue(), 'label');
	await chip(board, 'All').click();
	await until('All does not take the group off', async () => (await rows(board)).length === 12);
	await find.fill('no such card');
	await table.getByText(/no such card/).waitFor();
	await find.fill('');
	ok('words and groups filter the Table and the Timeline together, and stay between the two');

	await key(board, 'Table').click();
	await board.getByRole('button', { name: /^Color by/ }).click();
	await page.getByRole('menuitemradio', { name: 'Priority' }).click();
	await key(board, 'Group by color').click();
	await until('the rows are not grouped by priority', async () => (await rows(board)).slice(0, 2).join() === 'Pack the van,Order paper bags');
	assert.equal(await key(board, 'Group by color').getAttribute('aria-pressed'), 'true');
	await chip(board, 'Urgent').click();
	await until('Urgent does not filter', async () => (await rows(board)).join() === 'Pack the van');
	await chip(board, 'Urgent').click();
	await key(board, 'Group by color').click();
	await board.getByRole('button', { name: /^Color by/ }).click();
	await page.getByRole('menuitemradio', { name: 'Status' }).click();
	await board.getByRole('button', { name: /^Set aside/ }).first().click();
	await until('Set aside does not bring its card', async () => (await rows(board)).includes('Rent a tent'));
	await board.getByRole('button', { name: /^Set aside/ }).first().click();
	ok('Color by, Group by color and Set aside work from the toolbar');

	const picks = board.locator('.pick'), inspector = board.locator('aside');
	const titles = await rows(board);
	await picks.first().focus();
	const focused = () => page.evaluate(() => document.activeElement?.querySelector('span')?.textContent);
	for (const [press, index] of [['ArrowDown', 1], ['ArrowDown', 2], ['ArrowUp', 1], ['End', titles.length - 1], ['Home', 0], ['ArrowUp', 0]]) {
		await page.keyboard.press(press);
		assert.equal(await focused(), titles[index], press);
		await inspector.getByRole('heading', { name: titles[index], exact: true }).waitFor();
	}
	await picks.filter({ hasText: 'Paint the sign' }).press('Enter');
	await inspector.getByRole('button', { name: 'Open card' }).click();
	const dialog = page.getByRole('dialog').filter({ has: page.locator('#card-title') });
	await dialog.waitFor();
	assert.equal(await page.locator('#card-title').inputValue(), 'Paint the sign');
	await page.keyboard.press('Escape');
	await dialog.waitFor({ state: 'detached' });
	ok('arrows, Home, End and Enter choose a card, and its details open it');

	await key(board, 'Timeline').click();
	await board.locator('th.today').waitFor();
	assert.equal(await board.locator('td.day i').count(), 1);
	await key(board, 'Next week').click();
	assert.equal(await board.locator('th.today').count(), 0);
	await board.locator('tr').filter({ hasText: 'Paint the sign' }).locator('td.day i').waitFor();
	const week = await board.locator('.week b').textContent();
	await key(board, 'Table').click();
	await key(board, 'Timeline').click();
	assert.equal(await board.locator('.week b').textContent(), week);
	await key(board, 'Previous week').click();
	await key(board, 'Previous week').click();
	assert.equal(await board.locator('th.today').count(), 0);
	await key(board, 'Today').click();
	await board.locator('th.today').waitFor();
	ok('the week moves back and forth, stays between views, and Today returns');

	// Tab goes the way the eye does: row by row, from the start to the end.
	await key(board, 'Cards').focus();
	const stops = [];
	for (let n = 0; n < 40; n++) {
		const at = await page.evaluate(() => { const node = document.activeElement, box = node.getBoundingClientRect(); return node.closest('.board-tools, .color-row') ? { row: node.closest('.board-tools') ? 0 : 1, left: box.left, name: node.getAttribute('aria-label') ?? node.textContent.trim() } : null; });
		if (!at) break;
		stops.push(at);
		await page.keyboard.press('Tab');
	}
	assert(stops.length >= 18, `only ${stops.length} stops: ${stops.map((stop) => stop.name)}`);
	stops.forEach((stop, n) => { if (n) assert(stop.row > stops[n - 1].row || (stop.row === stops[n - 1].row && stop.left > stops[n - 1].left), `${stop.name} comes too early`); });
	await key(board, 'New card').press('Enter');
	await dialog.waitFor();
	await page.keyboard.press('Escape');
	await dialog.waitFor({ state: 'detached' });
	ok('the keyboard reaches everything in the toolbar in reading order');

	// A card moves while the overview is out of sight: it is there when the overview comes back.
	await key(board, 'Cards').click();
	if (await key(board, 'Overview').getAttribute('aria-pressed') === 'false') await key(board, 'Overview').click();
	const changed = board.locator('.project-map section').filter({ hasText: 'Changed recently' });
	await changed.getByText('Label jar 12').waitFor();
	await key(board, 'Table').click();
	await api(`/api/projects/${room}/tasks/${bags.taskId}`, mina.accessToken, { expectedRevision: 1, title: 'Order paper bags', status: 'done', priority: 'high', ...mine, dueDateMillis: day(0) }, 'PUT');
	await until('the Table does not hear of the move', async () => /Done/.test(await board.locator('tr').filter({ hasText: 'Order paper bags' }).textContent()));
	await key(board, 'Cards').click();
	await until('the overview does not show the move', async () => /Order paper bags\s+\S.*→ Done/.test(await changed.textContent()));
	await key(board, 'Overview').click();
	ok('a card moved in another view shows in the overview at once');
	await page.context().close();

	const small = await open(390, 844);
	await key(small, 'Table').click();
	const low = await small.evaluate((node) => [...node.querySelectorAll('.board-tools button, .board-tools label, .color-row button')].filter((item) => item.getBoundingClientRect().height < 43.5).map((item) => item.textContent.trim()));
	assert.deepEqual(low, [], 'too small for a finger');
	await small.getByRole('searchbox').fill('van');
	await until('the words do not filter on a phone', async () => (await rows(small)).join() === 'Pack the van');
	await small.locator('.pick').tap();
	const sheet = page.getByRole('dialog').filter({ has: page.locator('.inspect') });
	await sheet.getByRole('heading', { name: 'Pack the van' }).waitFor();
	await page.keyboard.press('Escape');
	await sheet.waitFor({ state: 'detached' });
	await small.getByRole('searchbox').fill('');
	await key(small, 'Timeline').tap();
	await chip(small, 'In progress').tap();
	await until('the group does not filter on a phone', async () => (await rows(small)).join() === 'Paint the sign');
	await key(small, 'Next week').tap();
	await small.locator('td.day i').waitFor();
	await small.getByRole('button', { name: /^Set aside/ }).tap();
	assert.deepEqual((await size(small)).off, [], 'with the set-aside group something runs off the side');
	await small.getByRole('button', { name: /^Color by/ }).tap();
	await page.getByRole('menuitemradio', { name: 'Assignee' }).tap();
	await until('the groups do not follow Color by', async () => await chip(small, 'Mina').count() === 1);
	assert.deepEqual((await size(small)).off, [], 'with people something runs off the side');
	ok('on a phone the filter, the groups, the week and the details work, and every key is big enough');

	assert.deepEqual(errors, []);
	console.log(JSON.stringify({ passed: passed.length, shots }));
} catch (error) {
	await page?.screenshot({ path: `${shots}/failed.png` }).catch(() => {});
	console.log(JSON.stringify({ passed: passed.length, shots, errors }));
	throw error;
} finally {
	await browser.close();
	await server.stop();
}
