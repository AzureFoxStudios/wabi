// A room that is hidden from the moment it is made, the bot keys a new owner is told about, and
// what the switch for bots in a private chat says, in the real app at desktop and phone width.
// It starts an empty server of its own: see disposable-server.mjs. Set WABI_SMOKE_SHOTS to a
// folder to keep pictures of each screen.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { io } from 'socket.io-client';
import { createServer } from './browser-check-setup.mjs';
import { emptyServer } from './disposable-server.mjs';
import { openAdmin, openDmConversation, runInPage, waitForAppShell } from './smoke-shell.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const password = 'Local-fixture-only-3200!';
const server = await emptyServer();
const backend = server.origin;
let browser, vite;

async function ask(token, method, path, body, headers = {}) {
	const bearer = token ? { Authorization: token.startsWith('Bot ') ? token : `Bearer ${token}` } : {};
	const response = await fetch(`${backend}/api${path}`, {
		method, headers: { 'Content-Type': 'application/json', ...bearer, ...headers },
		body: body === undefined ? undefined : JSON.stringify(body)
	});
	return { status: response.status, data: await response.json().catch(() => ({})) };
}
async function ok(...request) {
	const { status, data } = await ask(...request);
	assert.ok(status < 300, `${request[1]} ${request[2]}: ${status} ${JSON.stringify(data)}`);
	return data;
}
const shot = async (page, name) => {
	if (process.env.WABI_SMOKE_SHOTS) await page.screenshot({ path: join(process.env.WABI_SMOKE_SHOTS, `${name}.png`) });
};

try {
	const register = (username) => ok(null, 'POST', '/auth/register', { username, password });
	const first = await register('former_fixture'), next = await register('next_fixture'), member = await register('member_fixture');
	for (const account of [first, next, member]) await ok(account.accessToken, 'POST', '/server-center/reception/complete', {});
	const stepup = async (account) => ({ 'X-Stepup-Token': (await ok(account.accessToken, 'POST', '/auth/stepup', { password })).stepupToken });
	const bot = async (username) => {
		const made = await ok(first.accessToken, 'POST', '/bot/create', { username }, await stepup(first));
		return { id: made.botUserId ?? made.userId ?? made.id, key: made.token ?? made.botToken };
	};
	const wren = await bot('wren_fixture'), finch = await bot('finch_fixture');

	process.env.VITE_SOCKET_URL = backend;
	process.env.VITE_WABI_LOCAL_MOCK = '0';
	vite = await createServer({ root, server: { host: '127.0.0.1', port: 0, open: false } });
	await vite.listen();
	const address = `http://127.0.0.1:${vite.httpServer.address().port}`;
	browser = await chromium.launch({
		executablePath: process.env.WABI_SMOKE_CHROMIUM_PATH || undefined,
		// A headless browser says it has no mouse; the picked roles look different under one.
		args: ['--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4']
	});
	async function open(account, viewport = { width: 1440, height: 900 }) {
		const context = await browser.newContext({ viewport, deviceScaleFactor: 2 });
		const page = await context.newPage();
		page.setDefaultTimeout(10_000);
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
	const language = (page, code) => runInPage(page, (code) => import('/src/lib/i18n/index.ts').then((i18n) => i18n.setAppLocale(code)), code);
	const noSideways = async (page, where) => assert.equal(
		await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1), false, `${where} runs off the side`);

	// ---- A room nobody hears of -----------------------------------------------------------
	const memberPage = await open(member);
	const heard = [];
	const listener = io(backend, { auth: { token: member.accessToken }, transports: ['websocket'], forceNew: true });
	listener.onAny((...event) => heard.push(JSON.stringify(event)));
	await new Promise((resolve, reject) => { listener.once('init', resolve); listener.once('connect_error', reject); listener.once('connect', () => listener.emit('join', 'fixture')); });
	const ownerPage = await open(first);
	const form = ownerPage.locator('.create-channel-dialog');
	/** Type a few letters of a role and click it: it stands above with its check. */
	async function pickRole(access, role) {
		await access.getByRole('combobox').fill(role.slice(0, 5).toLowerCase());
		await access.getByRole('option', { name: role }).click();
		await access.getByRole('button', { name: `Remove ${role}` }).waitFor();
	}
	async function make(name, who, ai) {
		await ownerPage.evaluate(() => window.dispatchEvent(new CustomEvent('wabi:create-channel', { detail: { type: 'forum' } })));
		await form.locator('#create-channel-name').fill(name);
		const access = form.getByRole('group', { name: 'Who can open' });
		await access.getByText('All signed-in accounts').waitFor();
		for (const role of who) await pickRole(access, role);
		if (ai) {
			await form.getByRole('button', { name: 'AI accounts in this room' }).click();
			await ownerPage.getByRole('menuitemradio', { name: ai }).click();
		}
		await shot(ownerPage, `new-room-${name}`);
		await form.getByRole('button', { name: 'Create channel' }).click();
		await form.waitFor({ state: 'detached' });
	}
	await make('cellar-fixture', ['Admins and owner'], 'Human space');
	await make('porch-fixture', [], '');
	await memberPage.getByText('porch-fixture').first().waitFor();
	assert.equal(await memberPage.getByText('cellar-fixture').count(), 0, 'the member sees the hidden room');
	const { channels } = await ok(first.accessToken, 'GET', '/channels');
	const [cellar, porch] = ['cellar-fixture', 'porch-fixture'].map((name) => channels.find((room) => room.name === name));
	const told = heard.join('\n');
	assert.ok(told.includes(`"${porch.id}"`), 'the live connection was not listened to');
	assert.ok(!told.includes(`"${cellar.id}"`) && !told.includes(cellar.name), 'the member was told of the hidden room');
	assert.equal((await ask(member.accessToken, 'GET', `/channels/${cellar.id}/messages`)).status, (await ask(member.accessToken, 'GET', '/channels/999999/messages')).status);

	// ---- A room that several roles open -----------------------------------------------------
	const [crew, band] = [{ id: 'community-crew', name: 'Strawberry Crew' }, { id: 'community-band', name: 'Banana Jammers' }];
	const { revision } = await ok(first.accessToken, 'GET', '/server-center/community-roles');
	await ok(first.accessToken, 'PUT', '/server-center/community-roles', { expectedRevision: revision, roles: [crew, band].map((role) => ({ ...role, selfAssignable: false })) });
	await ok(first.accessToken, 'PUT', `/server-center/members/${member.user.id}/roles`, { roleIds: [band.id] });
	await make('den-fixture', [crew.name, band.name], '');
	await make('hut-fixture', [crew.name], '');
	await memberPage.getByText('den-fixture').first().waitFor();
	assert.equal(await memberPage.getByText('hut-fixture').count(), 0, 'one role opened a room that asks for another');
	const opened = async (name) => { const { roleIds } = await ok(first.accessToken, 'GET', '/server-center/channel-gates'); return roleIds[(await ok(first.accessToken, 'GET', '/channels')).channels.find((room) => room.name === name).id]; };
	assert.deepEqual(await opened('den-fixture'), [crew.id, band.id]);

	// The list under Admin names the roles, and leads to where they are changed.
	await openAdmin(ownerPage);
	await ownerPage.locator('.admin-center-stage').getByRole('navigation', { name: 'Server Center sections', exact: true }).getByRole('button', { name: 'Channels', exact: true }).click();
	await ownerPage.getByRole('button', { name: 'Who can open den-fixture: Strawberry Crew, Banana Jammers. Change' }).click();
	const settings = ownerPage.getByRole('dialog').filter({ has: ownerPage.getByRole('tab', { name: 'Permissions' }) });
	const access = settings.getByRole('group', { name: /Who can open/ });
	await shot(ownerPage, 'room-roles-settings');
	const chip = access.getByRole('button', { name: `Remove ${band.name}` });
	await chip.waitFor();
	const marks = () => chip.locator('.role-chip__mark svg').evaluateAll((both) => both.map((mark) => Number(getComputedStyle(mark).opacity)));
	assert.deepEqual(await marks(), [1, 0], 'a picked role has its check');
	await chip.hover();
	await ownerPage.waitForTimeout(300);
	assert.deepEqual(await marks(), [0, 1], 'pointing at it shows the x');
	await shot(ownerPage, 'room-roles-remove');
	await chip.click();
	await chip.waitFor({ state: 'detached' });
	assert.deepEqual(await opened('den-fixture'), [crew.id, band.id], 'nothing changes before Save');
	await settings.getByRole('button', { name: /^Save/ }).click();
	await settings.waitFor({ state: 'detached' });
	await memberPage.getByText('den-fixture').first().waitFor({ state: 'detached' });
	assert.deepEqual(await opened('den-fixture'), [crew.id]);
	await runInPage(ownerPage, async () => (await import('/src/lib/layoutStore.ts')).layoutStore.setCenterPanelView('chat'));

	await ownerPage.setViewportSize({ width: 390, height: 780 });
	await ownerPage.evaluate(() => window.dispatchEvent(new CustomEvent('wabi:create-channel', { detail: { type: 'forum' } })));
	await form.waitFor();
	for (const code of ['es', 'th', 'en']) {
		await language(ownerPage, code);
		await ownerPage.waitForTimeout(200);
		await noSideways(ownerPage, `the new channel form in ${code}`);
		await shot(ownerPage, `new-room-phone-${code}`);
	}
	await ownerPage.context().close();

	// ---- The switch in a private chat -----------------------------------------------------
	const chat = new Promise((resolve) => listener.once('dm-created', resolve));
	listener.emit('create-dm', { targetUserId: `user-${wren.id}` });
	await openDmConversation(memberPage, (await chat).channelId);
	listener.close();
	const bots = memberPage.locator('.dm-bots-action');
	await bots.waitFor();
	await bots.hover();
	await memberPage.getByText('this switch changes nothing even when it is on', { exact: false }).first().waitFor();
	await shot(memberPage, 'bot-switch');

	// ---- The new owner is told ------------------------------------------------------------
	const nextPage = await open(next);
	assert.equal(await nextPage.getByText('The former owner may still have', { exact: false }).count(), 0);
	await ok(first.accessToken, 'POST', '/admin/transfer-ownership', { userId: next.user.id }, await stepup(first));
	await nextPage.getByText('The former owner may still have the keys of', { exact: false }).waitFor();
	await shot(nextPage, 'handover-notice');
	await nextPage.getByRole('button', { name: 'Look at them' }).click();
	const panel = nextPage.locator('.old-keys');
	await panel.getByText('wren_fixture').waitFor();
	await shot(nextPage, 'old-keys');
	await panel.getByRole('button', { name: 'Renew the key of wren_fixture' }).click();
	const question = nextPage.locator('dialog, [role=dialog], [role=alertdialog]').filter({ hasText: 'Renew the key of wren_fixture?' }).last();
	await question.locator('input[type=password]').fill(password);
	await question.getByRole('button', { name: 'Renew key' }).click();
	await nextPage.getByRole('button', { name: 'I have copied it' }).click();
	await panel.getByText('wren_fixture has a new key.', { exact: false }).waitFor();
	// The page says it first and then asks the server for the list again.
	await panel.locator('li', { hasText: 'wren_fixture' }).waitFor({ state: 'detached' });
	assert.equal((await ask(`Bot ${wren.key}`, 'GET', '/bot/rooms')).status, 401, 'the old key still works');
	await nextPage.setViewportSize({ width: 390, height: 780 });
	for (const code of ['es', 'th', 'en']) {
		await language(nextPage, code);
		await nextPage.waitForTimeout(200);
		await noSideways(nextPage, `the bot keys in ${code}`);
		await shot(nextPage, `old-keys-phone-${code}`);
	}
	await panel.getByRole('button', { name: 'I know, do not show this again' }).click();
	await panel.getByText('Noted.', { exact: false }).waitFor();
	await panel.locator('li').first().waitFor({ state: 'detached' });
	assert.equal((await ask(`Bot ${finch.key}`, 'GET', '/bot/rooms')).status, 200, '"I know" switched a bot off');
	await nextPage.reload({ waitUntil: 'networkidle' });
	await waitForAppShell(nextPage);
	await nextPage.waitForTimeout(1000);
	assert.equal(await nextPage.getByText('The former owner may still have', { exact: false }).count(), 0, 'the notice came back');
	console.log('Rooms and handovers: a hidden room is never heard of, any one of its roles opens a room, the bot switch says what it does not change, and the new owner renews or notes the old bot keys.');
} catch (error) {
	for (const [index, page] of (browser?.contexts() ?? []).flatMap((context) => context.pages()).entries()) await shot(page, `failed-${index}`).catch(() => {});
	throw error;
} finally {
	await browser?.close();
	await vite?.close();
	await server.stop();
}
