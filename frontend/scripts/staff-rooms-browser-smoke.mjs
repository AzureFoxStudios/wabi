// Announcement channels, deleting channels, look-alike names and what a role opens, in the real app
// at desktop and phone width: a member meets a sentence instead of the message field, an admin's
// Delete comes and goes with the owner's switch, only the owner sees which names look alike, and
// Welcome tells a new member which rooms a role opens.
// It starts an empty server of its own: see disposable-server.mjs. Set WABI_SMOKE_SHOTS to a
// folder to keep pictures of each screen.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { io } from 'socket.io-client';
import { createServer } from './browser-check-setup.mjs';
import { emptyServer } from './disposable-server.mjs';
import { openAdmin as openAdminPages, openSettings, resizeWindow, waitForAppShell } from './smoke-shell.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const password = 'Local-fixture-only-3200!';
const server = await emptyServer();
const backend = server.origin;
let browser, vite;

async function api(token, method, path, body) {
	const response = await fetch(`${backend}/api${path}`, {
		method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
		body: body === undefined ? undefined : JSON.stringify(body)
	});
	const data = await response.json().catch(() => ({}));
	return { status: response.status, data };
}
async function ok(...request) {
	const { status, data } = await api(...request);
	assert.ok(status < 300, `${request[1]} ${request[2]}: ${status} ${JSON.stringify(data)}`);
	return data;
}
/** One live connection for the few things only the socket does. */
async function live(token, work) {
	const socket = io(backend, { auth: { token }, transports: ['websocket'], forceNew: true });
	try {
		await new Promise((resolve, reject) => { socket.once('connect', resolve); socket.once('connect_error', reject); });
		socket.emit('join', 'fixture');
		await new Promise((resolve) => socket.once('init', resolve));
		return await work(socket);
	} finally { socket.close(); }
}

const shot = async (page, name) => {
	if (process.env.WABI_SMOKE_SHOTS) await page.screenshot({ path: join(process.env.WABI_SMOKE_SHOTS, `${name}.png`) });
};

try {
	const owner = await ok(null, 'POST', '/auth/register', { username: 'owner_fixture', password });
	const join_ = async (username) => ok(null, 'POST', '/auth/register', { username, password });
	const admin = await join_('admin_fixture');
	const member = await join_('member_fixture');
	const { stepupToken } = await ok(owner.accessToken, 'POST', '/auth/stepup', { password });
	await live(owner.accessToken, async (socket) => {
		socket.emit('assign-role', { targetUserId: admin.user.id, roleName: 'admin', requestId: 'r1', stepupToken });
		await new Promise((resolve, reject) => {
			socket.on('assign-role-error', (error) => reject(new Error(JSON.stringify(error))));
			const poll = setInterval(async () => {
				if ((await api(admin.accessToken, 'GET', '/admin/policies/channel_deletion')).status === 200) { clearInterval(poll); resolve(); }
			}, 100);
			setTimeout(() => { clearInterval(poll); reject(new Error('the admin role did not arrive')); }, 8000);
		});
	});
	const room = async (name, channel_type) => (await ok(owner.accessToken, 'POST', '/channels', { name, channel_type })).id;
	for (const account of [owner, admin, member]) await ok(account.accessToken, 'POST', '/server-center/reception/complete', {});
	const news = await room('news-fixture', 'announcement');
	const spare = await room('spare-fixture', 'text');
	for (const account of [admin, member]) for (const id of [news, spare]) await ok(account.accessToken, 'POST', `/channels/${id}/join`, {});
	await ok(owner.accessToken, 'POST', '/messages', { channel_id: news, content: 'Staff news of the day' });
	// The member's own message there, as one written before the room was for staff only: posted
	// while they were staff themselves.
	const role = (roleName) => live(owner.accessToken, async (socket) => {
		socket.emit('assign-role', { targetUserId: member.user.id, roleName });
		await new Promise((resolve) => setTimeout(resolve, 600));
	});
	await role('mod');
	await ok(member.accessToken, 'POST', '/messages', { channel_id: news, content: 'My own old words' });
	await role('member');
	assert.equal((await api(member.accessToken, 'POST', '/messages', { channel_id: news, content: 'no' })).status, 403);
	// Two accounts that look alike, from a time when the owner allowed it.
	await ok(owner.accessToken, 'POST', '/admin/policies/account_names', { refuseLookAlikes: false });
	await join_('robin_fixture'); await join_('r0bin_fixture');
	await ok(owner.accessToken, 'POST', '/admin/policies/account_names', { refuseLookAlikes: true });

	process.env.VITE_SOCKET_URL = backend;
	process.env.VITE_WABI_LOCAL_MOCK = '0';
	vite = await createServer({ root, server: { host: '127.0.0.1', port: 0, open: false } });
	await vite.listen();
	const address = `http://127.0.0.1:${vite.httpServer.address().port}`;
	browser = await chromium.launch({ executablePath: process.env.WABI_SMOKE_CHROMIUM_PATH || undefined });

	async function open(account, viewport, touch = false) {
		const context = await browser.newContext({ viewport, hasTouch: touch, deviceScaleFactor: 2 });
		const page = await context.newPage();
		page.setDefaultTimeout(8_000);
		page.setDefaultNavigationTimeout(90_000);
		await page.addInitScript(({ backend, account }) => {
			const scope = encodeURIComponent(backend);
			sessionStorage.setItem(`wabi_auth_token:${scope}`, account.accessToken);
			localStorage.setItem(`wabi_username:${scope}`, account.user.username);
			localStorage.setItem(`wabi_db_user_id:${scope}`, String(account.user.id));
		}, { backend, account });
		await page.goto(address, { waitUntil: 'networkidle' });
		await waitForAppShell(page);
		return page;
	}
	// The page keeps the promise until it has settled. The debugging link holds it only weakly, and a busy
	// GitHub machine once lost one: "Resulting promise was garbage collected".
	const show = (page, id) => page.evaluate((id) => (window.__step = import('/src/lib/channelStore.ts').then((store) => store.switchChannel(id))), id);
	const language = (page, code) => page.evaluate((code) => (window.__step = import('/src/lib/i18n/index.ts').then((i18n) => i18n.setAppLocale(code))), code);
	const noSideways = async (page, where) => assert.equal(
		await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1), false, `${where} runs off the side`);
	const desktop = { width: 1440, height: 900 }, phone = { width: 390, height: 780 };

	// ---- Announcement channel -------------------------------------------------------------
	const note = (page) => page.locator('.composer .composer__notice', { hasText: 'Only moderators and above post' });
	for (const [name, viewport] of [['desktop', desktop], ['phone', phone]]) {
		const page = await open(member, viewport);
		await show(page, news);
		await page.getByText('Staff news of the day').first().waitFor();
		await note(page).waitFor();
		assert.equal(await page.locator('.composer textarea').count(), 0, `${name}: the member still has a field`);
		await noSideways(page, `${name}: the announcement channel`);
		await shot(page, `announcement-member-${name}`);
		await page.getByText('My own old words').first().click({ button: 'right' });
		const menu = page.getByRole('menu').last();
		await menu.waitFor();
		const rows = (await menu.getByRole('menuitem').allInnerTexts()).map((row) => row.split('\n')[0].trim());
		for (const gone of ['Reply', 'Edit message', 'Quick mention']) assert.ok(!rows.includes(gone), `${name}: ${gone} is offered: ${rows}`);
		for (const kept of ['Add reaction', 'Copy text', 'Delete message']) assert.ok(rows.includes(kept), `${name}: ${kept} is missing: ${rows}`);
		await shot(page, `announcement-menu-${name}`);
		await page.keyboard.press('Escape');
		await show(page, spare);
		await page.locator('.composer textarea').waitFor();
		assert.equal(await note(page).count(), 0);
		for (const code of ['es', 'th']) {
			await language(page, code);
			await show(page, news);
			await page.locator('.composer .composer__notice').waitFor();
			await noSideways(page, `${name}: the announcement channel in ${code}`);
			await shot(page, `announcement-member-${name}-${code}`);
			await show(page, spare);
			await page.locator('.composer textarea').waitFor();
		}
		await page.context().close();
	}
	const adminPage = await open(admin, desktop);
	await show(adminPage, news);
	await adminPage.locator('.composer textarea').waitFor();

	// ---- Deleting channels ----------------------------------------------------------------
	async function openAdmin(page, name) {
		await openAdminPages(page);
		await adminTab(page, name);
	}
	async function adminTab(page, name) {
		await page.locator('.admin-center-stage nav button', { hasText: name }).first().click();
	}
	const sidebarRow = (page) => page.locator('.channel-sidebar, aside, nav').getByText('spare-fixture', { exact: true }).first();
	async function offersDelete(page) {
		await sidebarRow(page).click({ button: 'right' });
		const menu = page.getByRole('menu').last();
		await menu.waitFor();
		const found = await menu.getByRole('menuitem', { name: 'Delete channel' }).count();
		await page.keyboard.press('Escape');
		await menu.waitFor({ state: 'hidden' });
		return found > 0;
	}
	assert.equal(await offersDelete(adminPage), false, 'an admin is offered Delete before the owner allowed it');
	const ownerPage = await open(owner, desktop);
	assert.equal(await offersDelete(ownerPage), true, 'the owner lost Delete');
	await openAdmin(ownerPage, 'Channels');
	await ownerPage.locator('.channels-center').getByText('news-fixture').first().waitFor();
	const deletion = ownerPage.getByRole('switch', { name: 'Admins may delete channels' });
	assert.equal(await deletion.count(), 1);
	assert.equal(await deletion.getAttribute('aria-checked') ?? String(await deletion.isChecked()), 'false');
	await shot(ownerPage, 'channels-owner-desktop');
	await deletion.click();
	await ownerPage.getByText('Saved.', { exact: true }).waitFor();
	assert.equal(await ownerPage.locator('input[type=password]').count(), 0, 'a password was asked');
	await adminPage.waitForTimeout(500);
	assert.equal(await offersDelete(adminPage), true, 'the admin did not get Delete live');
	await openAdmin(adminPage, 'Channels');
	await adminPage.getByText('Only the owner can change this.').waitFor();
	assert.equal(await adminPage.getByRole('switch', { name: 'Admins may delete channels' }).count(), 0);
	await shot(adminPage, 'channels-admin-desktop');
	await deletion.click();
	await ownerPage.waitForTimeout(800);
	assert.equal((await api(admin.accessToken, 'DELETE', `/channels/${spare}`)).status, 403);

	// ---- Look-alike names -----------------------------------------------------------------
	await adminTab(ownerPage, 'People');
	const names = ownerPage.getByRole('switch', { name: "Refuse names that look like another account's name" });
	await names.waitFor();
	const clash = ownerPage.locator('.names__list li');
	await clash.waitFor();
	assert.match(await clash.innerText(), /robin_fixture[\s\S]*r0bin_fixture/);
	await shot(ownerPage, 'names-owner-desktop');
	await names.click();
	await ownerPage.getByText('only exact copies of a name are refused', { exact: false }).waitFor();
	await names.click();
	await ownerPage.getByText('a new name may not be drawn like', { exact: false }).waitFor();
	await adminTab(adminPage, 'People');
	await adminPage.locator('#account-names-label').waitFor();
	assert.equal(await adminPage.locator('.names__list').count(), 0, 'an admin sees the list');
	assert.ok(!(await adminPage.locator('.names').innerText()).includes('r0bin'));
	await ownerPage.setViewportSize({ width: 320, height: 740 });
	for (const code of ['en', 'es', 'th']) {
		await language(ownerPage, code);
		await ownerPage.waitForTimeout(200);
		await noSideways(ownerPage, `People in ${code}`);
		await ownerPage.locator('.names').scrollIntoViewIfNeeded();
		await shot(ownerPage, `names-owner-320-${code}`);
	}
	await language(ownerPage, 'en');

	// ---- The refusal says why -------------------------------------------------------------
	const memberPage = await open(member, desktop);
	await openSettings(memberPage, 'Profile');
	for (const taken of ['robin_fixture', 'rob\u0456n_fixture']) {
		await memberPage.locator('#profile-display-name').fill(taken);
		await memberPage.locator('.w-profile__savebar').getByRole('button', { name: 'Save', exact: true }).click();
		await memberPage.getByText("That name is taken or looks too much like another account's name.", { exact: false }).waitFor();
	}
	await resizeWindow(memberPage, phone);
	await noSideways(memberPage, 'the profile form');
	await shot(memberPage, 'rename-refused-phone');
	// ---- Welcome says which rooms a role opens --------------------------------------------
	const maps = await room('maps-fixture', 'text'), cellar = await room('cellar-fixture', 'text');
	const vault = await room('vault-fixture', 'text');
	const [mapper, singer, keeper] = Array.from({ length: 3 }, () => `community-${crypto.randomUUID()}`);
	await ok(owner.accessToken, 'PUT', '/server-center/community-roles', {
		expectedRevision: 0,
		roles: [
			{ id: mapper, name: 'Mapper', description: 'Draws the maps', selfAssignable: true },
			{ id: singer, name: 'Singer', description: '', selfAssignable: true },
			{ id: keeper, name: 'Keeper', description: '', selfAssignable: false }
		],
		channelRoles: { [maps]: mapper, [cellar]: mapper, [vault]: keeper }
	});
	for (const [name, viewport] of [['desktop', desktop], ['phone', phone]]) {
		const page = await open(await join_(`newcomer_${name}`), viewport);
		const card = (role) => page.locator('.role-card', { has: page.getByText(role, { exact: true }) });
		await card('Mapper').waitFor();
		const words = (await card('Mapper').innerText()).split('\n').map((line) => line.trim()).filter(Boolean);
		assert.deepEqual(words, ['Mapper', 'Draws the maps', 'Opens these rooms:', '#maps-fixture', '#cellar-fixture', 'Choose role'], name);
		assert.ok(!(await card('Singer').innerText()).includes('Opens these rooms'), `${name}: a role without rooms promises some`);
		// Only staff give this one, so neither it nor its room is named to a newcomer.
		assert.equal(await card('Keeper').count(), 0);
		assert.equal(await page.getByText('vault-fixture').count(), 0, `${name}: a room nobody here may open is named`);
		for (const code of ['es', 'th', 'en']) {
			await language(page, code);
			await page.waitForTimeout(200);
			await card('Mapper').scrollIntoViewIfNeeded();
			await noSideways(page, `${name}: Welcome in ${code}`);
			await shot(page, `role-card-${name}-${code}`);
		}
		await card('Mapper').getByRole('button', { name: 'Choose role' }).click();
		await card('Mapper').getByRole('button', { name: 'Leave role' }).waitFor();
		await card('Mapper').locator('.guided-room', { hasText: 'maps-fixture' }).getByRole('button', { name: 'Open room' }).click();
		await page.locator('.composer textarea').waitFor();
		await shot(page, `role-card-opened-${name}`);
		await page.context().close();
	}
	console.log('Staff rooms and names: the note, the menus, both owner switches, the look-alike list and the rooms a role opens work at desktop and phone width.');
} catch (error) {
	for (const [index, page] of (browser?.contexts() ?? []).flatMap((context) => context.pages()).entries()) await shot(page, `failed-${index}`).catch(() => {});
	throw error;
} finally {
	await browser?.close();
	await vite?.close();
	await server.stop();
}
