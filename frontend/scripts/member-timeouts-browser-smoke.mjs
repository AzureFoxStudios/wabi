// GOOD TEST. Caught: after a cancelled join, the next click on a voice room asked nobody and
//   gave no reason. Fixed in cd8e80fdc.
// Timeouts as people meet them, in the real app against an empty server of its own:
// the owner's choice for safety rules and the hints in Moderation, a member taken out of a voice
// room and told until when, and a moderator who ends the timeout from the member's profile.
// WABI_SHOTS names a folder for screenshots; without it none are kept.
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { io } from 'socket.io-client';
import { createServer } from './browser-check-setup.mjs';
import { emptyServer } from './disposable-server.mjs';
import { openAdmin, resizeWindow, waitForAppShell } from './smoke-shell.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const server = await emptyServer();
const backend = server.origin;
let browser, vite, ownerSocket;

async function api(account, method, path, body, expected = 200) {
	const response = await fetch(`${backend}/api${path}`, {
		method, headers: { 'Content-Type': 'application/json', ...(account ? { Authorization: `Bearer ${account.accessToken}` } : {}) },
		body: body === undefined ? undefined : JSON.stringify(body)
	});
	const data = await response.json().catch(() => ({}));
	assert.equal(response.status, expected, `${method} ${path}: ${JSON.stringify(data)}`);
	return data;
}
const register = (username) => api(null, 'POST', '/auth/register', { username, password: 'Local-fixture-only-7300!' });

try {
	const owner = await register('garden_owner');
	const moderator = await register('garden_helper');
	const member = await register('garden_member');
	const make = async (name, channel_type) => (await api(owner, 'POST', '/channels', { name, channel_type })).id;
	const text = await make('beans', 'text');
	const voice = await make('Greenhouse', 'voice');
	for (const account of [moderator, member]) for (const room of [text, voice]) await api(account, 'POST', `/channels/${room}/join`);
	ownerSocket = io(backend, { transports: ['websocket'], auth: { token: owner.accessToken } });
	await new Promise((resolve, reject) => { ownerSocket.once('connect', resolve); ownerSocket.once('connect_error', reject); });
	ownerSocket.emit('assign-role', { targetUserId: moderator.user.id, roleName: 'mod', requestId: 'r' });
	await new Promise((resolve) => setTimeout(resolve, 500));
	const post = async (words) => (await api(member, 'POST', '/messages', { channel_id: text, content: words })).id;
	const report = async (words) => (await api(owner, 'POST', '/server-center/reports', { channelId: text, messageId: await post(words), reason: 'Too many turnips' })).report.id;
	const first = await report('turnip');

	process.env.VITE_SOCKET_URL = backend;
	process.env.VITE_WABI_LOCAL_MOCK = '0';
	vite = await createServer({
		root, server: { host: '127.0.0.1', port: 0, open: false },
		plugins: [{ name: 'mount-fixture', resolveId: (id) => id === 'virtual:mount' ? '\0mount' : undefined, load: (id) => id === '\0mount' ? "export { mount, unmount } from 'svelte';" : undefined }]
	});
	await vite.listen();
	const origin = `http://127.0.0.1:${vite.httpServer.address().port}`;
	browser = await chromium.launch({
		executablePath: process.env.WABI_SMOKE_CHROMIUM_PATH || undefined,
		args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream']
	});
	const open = async (account, viewport = { width: 1440, height: 900 }) => {
		const context = await browser.newContext({ viewport, permissions: ['microphone'], deviceScaleFactor: process.env.WABI_SHOTS ? 2 : 1 });
		const page = await context.newPage();
		page.setDefaultTimeout(20_000);
		page.setDefaultNavigationTimeout(90_000);
		page.failures = [];
		page.on('pageerror', (error) => page.failures.push(error.message));
		await page.addInitScript(({ backend, account }) => {
			const scope = encodeURIComponent(backend);
			sessionStorage.setItem(`wabi_auth_token:${scope}`, account.accessToken);
			localStorage.setItem(`wabi_username:${scope}`, account.user.username);
			localStorage.setItem(`wabi_db_user_id:${scope}`, String(account.user.id));
			localStorage.setItem('notificationsEnabled', 'false');
		}, { backend, account });
		await page.goto(origin, { waitUntil: 'networkidle' });
		await waitForAppShell(page);
		return page;
	};
	const shot = async (page, name) => { if (process.env.WABI_SHOTS) await page.screenshot({ path: `${process.env.WABI_SHOTS}/${name}.png` }); };
	const speak = (page, code) => page.evaluate(async (code) => (await import('/src/lib/i18n/index.ts')).setAppLocale(code), code);

	// ---- the owner: Admin
	const admin = await open(owner);
	const pages = await openAdmin(admin);
	const go = async (selector) => {
		for (let index = 0; index < await pages.count(); index++) {
			await pages.nth(index).click();
			if (await admin.locator(selector).waitFor({ timeout: 1500 }).then(() => true, () => false)) return;
		}
		throw new Error(`no Admin page shows ${selector}`);
	};
	await go('.safety-center');
	const choices = admin.locator('.admins-mode input[type=radio]');
	await choices.first().waitFor();
	assert.equal(await choices.count(), 3);
	assert.equal(await admin.locator('.admins-mode input:checked').inputValue(), 'skip', 'nothing saved skips admins');
	await choices.nth(2).check();
	await admin.locator('.admins-mode [role=status]').filter({ hasText: 'Saved.' }).waitFor();
	assert.equal((await api(owner, 'GET', '/admin/policies/safety_rules_for_admins')).config.mode, 'full');
	await admin.locator('.safety-center .toolbar button').click();
	await admin.locator('.rules article .grid select').nth(1).selectOption('timeout');
	await admin.locator('.rules .sc-hint').filter({ hasText: 'all community channels' }).waitFor();
	await shot(admin, 'safety-desktop');
	for (const code of ['en', 'es', 'th']) {
		await speak(admin, code);
		if (code !== 'en') assert.equal(await admin.locator('.admins-mode [role=status]').filter({ hasText: 'Saved.' }).count(), 0, `${code}: "Saved." stays English`);
		await resizeWindow(admin, { width: 390, height: 844 });
		const wide = await admin.locator('.safety-center').evaluate((node) => node.scrollWidth - node.clientWidth);
		assert.ok(wide <= 1, `${code}: the safety page is ${wide}px too wide`);
		await admin.locator('.admins-mode').scrollIntoViewIfNeeded();
		await shot(admin, `safety-phone-${code}`);
	}
	await speak(admin, 'en');
	await admin.setViewportSize({ width: 1440, height: 900 });
	await go('.mod-center');

	// ---- the member: in the voice room when the timeout lands
	const guest = await open(member);
	const room = guest.getByText('Greenhouse', { exact: true }).first();
	await room.click();
	const listed = async () => {
		const answer = await new Promise((resolve) => {
			const heard = (state) => { if (state.channelId === voice) { ownerSocket.off('voice-channel-state', heard); resolve(state.members); } };
			ownerSocket.on('voice-channel-state', heard);
			ownerSocket.emit('voice-channel-subscribe', { channelId: voice, requestId: String(Math.random()) });
		});
		return answer.some((person) => person.userId === `user-${member.user.id}`);
	};
	const until = async (check, what) => { for (let round = 0; round < 60; round++) { if (await check()) return; await new Promise((resolve) => setTimeout(resolve, 200)); } throw new Error(what); };
	await until(listed, 'the member never got into the voice room');

	// The owner times them out from the report, reading how far it reaches.
	const card = admin.locator('.queue article').first();
	await card.getByRole('button', { name: 'Take action' }).click();
	await card.locator('.scope-hint').filter({ hasText: 'not even to listen' }).waitFor();
	await shot(admin, 'moderation-desktop');
	await card.locator('.case-action-form button').click();
	const removed = guest.getByText(/You are timed out and were taken out of the voice room\. You can join again after /).first();
	await removed.waitFor();
	await shot(guest, 'member-removed');
	await until(async () => !(await listed()), 'still in the voice room');

	// Asking again says why and until when; nothing offers to retry.
	await room.click();
	await guest.getByText(/You are timed out, so you can't join voice rooms until /).first().waitFor();
	await shot(guest, 'member-refused');
	assert.equal(await listed(), false);

	// ---- the moderator: on the member's profile
	const helper = await open(moderator);
	const profile = async (page) => page.evaluate(async ({ subject, admins }) => {
		const { mount, unmount } = await import('/@id/__x00__mount');
		const { default: Profile } = await import('/src/lib/components/UserPopoutImpl.svelte');
		if (window.shown) await unmount(window.shown);
		document.querySelector('#anchor')?.remove();
		const anchor = Object.assign(document.createElement('button'), { id: 'anchor', textContent: 'x' });
		anchor.style.cssText = 'position:fixed;top:60px;left:360px';
		document.body.append(anchor);
		window.shown = mount(Profile, { target: document.body, props: {
			user: { id: `user-${subject.id}`, username: subject.username, dbUserId: subject.id, color: '#999', status: 'offline', isRegistered: true, highestRole: admins ? 'admin' : 'member' },
			isOpen: true, isOwnProfile: false, anchorElement: anchor } });
	}, { subject: member.user, admins: false });
	await profile(helper);
	const timeouts = helper.locator('.timeout-card');
	await timeouts.getByRole('heading', { name: 'Timed out' }).waitFor();
	assert.match(await timeouts.innerText(), /From a report: Too many turnips/);
	await timeouts.scrollIntoViewIfNeeded();
	await shot(helper, 'profile-desktop');
	for (const code of ['es', 'th', 'en']) {
		await speak(helper, code);
		await helper.setViewportSize({ width: 390, height: 844 });
		await profile(helper);
		await timeouts.locator('button').waitFor();
		await timeouts.scrollIntoViewIfNeeded();
		const wide = await timeouts.evaluate((node) => node.scrollWidth - node.clientWidth);
		assert.ok(wide <= 1, `${code}: the card is ${wide}px too wide`);
		await shot(helper, `profile-phone-${code}`);
	}
	await timeouts.locator('button').click();
	const confirm = helper.getByRole('alertdialog').filter({ hasText: 'End @' }).or(helper.getByRole('dialog').filter({ hasText: 'End @' }));
	await confirm.waitFor();
	await shot(helper, 'profile-confirm');
	await confirm.getByRole('button', { name: 'End timeouts', exact: true }).click();
	await timeouts.getByRole('status').filter({ hasText: 'Timeouts ended: 1.' }).waitFor();
	await shot(helper, 'profile-ended');

	// Nobody put the member back; they walk in again themselves.
	assert.equal(await listed(), false, 'the member was put back');
	await room.click();
	await until(listed, 'the member could not join again');
	await post('beans it is');

	// Timed out while the app is still connecting them: here the relay's details are slow to come.
	// The next click has to ask the server again and say why not, without waiting for the old try.
	let answerRelay, relayAsked = false;
	const relayAnswered = new Promise((resolve) => { answerRelay = resolve; });
	await guest.route('**/api/media/turn-credentials*', async (route) => { relayAsked = true; await relayAnswered; await route.continue(); });
	await guest.reload({ waitUntil: 'networkidle' });
	await waitForAppShell(guest);
	await until(async () => !(await listed()), 'the member stayed in the voice room after a reload');
	await room.click();
	await until(listed, 'the member did not get into the voice room before the relay details');
	await until(() => relayAsked, 'the app never asked for the relay details');

	// A plain member sees no card.
	await api(owner, 'POST', `/server-center/reports/${first}/action`, { kind: 'channel_timeout', minutes: 5, reason: 'again' });
	await removed.waitFor();
	await room.click();
	await guest.getByText(/You are timed out, so you can't join voice rooms until /).first().waitFor();
	assert.equal(await guest.getByText(/aborted|cancelled/i).count(), 0, 'the earlier attempt was reported as an error');
	assert.equal(await listed(), false);
	answerRelay();
	assert.equal((await fetch(`${backend}/api/server-center/members/${member.user.id}/timeouts`, { headers: { Authorization: `Bearer ${member.accessToken}` } })).status, 403);

	// The owner ends it from the report and reads how many ended.
	await admin.locator('.mod-center .refresh').click();
	await card.getByRole('button', { name: 'Take action' }).click();
	await card.locator('select').selectOption('lift_channel_timeout');
	await card.locator('.scope-hint').filter({ hasText: 'none is ended' }).waitFor();
	await card.locator('.case-action-form button').click();
	await admin.locator('.mod-center [role=status]').filter({ hasText: 'Timeouts ended: 1.' }).waitFor();
	for (const page of [admin, guest, helper]) assert.deepEqual(page.failures, [], 'a page threw');
	console.log('PASS: safety choice, timeout hints, removal from voice, refusal with its end, and ending it from the profile and the report');
} finally {
	ownerSocket?.close();
	await browser?.close();
	await vite?.close();
	await server.stop();
}
