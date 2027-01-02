// Admin › Rules overview shows what the server does and leads to where each rule is changed; the
// Reference Desk switch and the "Moderators can handle reports" switch do what they say. Desktop and
// phone width, in every language Wabi ships. It starts an empty server of its own with made-up
// accounts. WABI_SMOKE_SCREENSHOTS names a folder for pictures.
import assert from 'node:assert/strict';
import { readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createServer } from './browser-check-setup.mjs';
import { emptyServer } from './disposable-server.mjs';
import { waitForAppShell } from './smoke-shell.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const pictures = process.env.WABI_SMOKE_SCREENSHOTS;
const server = await emptyServer();
const backend = server.origin;
const PASSWORD = 'Local-fixture-only-3200!';
let browser, vite;

async function api(path, { token, method = 'GET', body } = {}) {
	const response = await fetch(`${backend}/api${path}`, {
		method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
		body: body === undefined ? undefined : JSON.stringify(body)
	});
	return { status: response.status, body: await response.json().catch(() => null) };
}
async function register(username) {
	const { status, body } = await api('/auth/register', { method: 'POST', body: { username, password: PASSWORD } });
	assert.equal(status, 200, `register ${username}`);
	return { id: body.user.id, name: body.user.username, token: body.accessToken };
}
const deskFields = async (token) => Object.keys((await api('/public/frontend-app-metadata', { token })).body).filter((key) => key.startsWith('desk'));

try {
	const owner = await register('owner_fixture');
	const [admin, moderator, member] = [await register('admin_fixture'), await register('moderator_fixture'), await register('member_fixture')];
	const branding = await api('/admin/policies/frontend_app_metadata', { token: owner.token });
	assert.equal((await api('/admin/policies/frontend_app_metadata', { method: 'POST', token: owner.token, body: { ...branding.body.config, displayName: 'Fixture Town', deskWelcomeText: 'Fixture welcome text' } })).status, 200);

	process.env.VITE_SOCKET_URL = backend;
	process.env.VITE_WABI_LOCAL_MOCK = '0';
	vite = await createServer({ root, server: { host: '127.0.0.1', port: 0, open: false } });
	await vite.listen();
	browser = await chromium.launch({ executablePath: process.env.WABI_SMOKE_CHROMIUM_PATH || undefined });

	async function open(account, viewport = { width: 1440, height: 1000 }) {
		const context = await browser.newContext({ viewport, deviceScaleFactor: 2 });
		const page = await context.newPage();
		page.setDefaultTimeout(15_000);
		page.setDefaultNavigationTimeout(90_000);
		await page.addInitScript(({ backend, account }) => {
			const scope = encodeURIComponent(backend);
			sessionStorage.setItem(`wabi_auth_token:${scope}`, account.token);
			localStorage.setItem(`wabi_username:${scope}`, account.name);
			localStorage.setItem(`wabi_db_user_id:${scope}`, String(account.id));
		}, { backend, account });
		await page.goto(`http://127.0.0.1:${vite.httpServer.address().port}`, { waitUntil: 'networkidle' });
		await waitForAppShell(page);
		return page;
	}
	const picture = async (target, name) => { if (pictures) await target.screenshot({ path: join(pictures, `${name}.png`) }); };
	const setLanguage = (page, code) => page.evaluate(async (code) => (await import('/src/lib/i18n/index.ts')).setAppLocale(code), code);
	/** Open the Admin area on one page the way the app does it itself. */
	const adminPage = (page, section) => page.evaluate(async (section) => {
		(await import('/src/lib/adminNavigationState.ts')).adminSection.set(section);
		(await import('/src/lib/layoutStore.ts')).layoutStore.setCenterPanelView('admin');
	}, section);
	const row = (page, id) => page.locator(`.rules [data-rule="${id}"]`);
	const says = async (page, id, text) => row(page, id).locator('.value strong').getByText(text, { exact: true }).waitFor();
	const refresh = (page) => page.locator('.rules .top').getByRole('button').last().click();

	const page = await open(owner);
	// Give the two roles through the app's own connection, then have two people sign in with them.
	// Making an admin asks for the owner's password.
	const stepup = await api('/auth/stepup', { method: 'POST', token: owner.token, body: { password: PASSWORD } });
	assert.equal(stepup.status, 200);
	for (const [who, role] of [[admin, 'Admin'], [moderator, 'Moderator']]) {
		await page.evaluate(async ({ id, role, stepupToken }) => {
			const { socket } = await import('/src/lib/socket.ts');
			let current; socket.subscribe((value) => { current = value; })();
			await new Promise((resolve, reject) => {
				current.once('assign-role-success', resolve);
				current.once('assign-role-error', (answer) => reject(new Error(answer.error)));
				current.emit('assign-role', { requestId: role, targetUserId: id, roleName: role, stepupToken });
			});
		}, { id: who.id, role, stepupToken: stepup.body.stepupToken });
	}

	// ── The page, found the way a person finds it ──────────────────────────
	await page.getByRole('button', { name: 'Settings', exact: true }).click();
	const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
	await settings.getByRole('tab', { name: 'Admin', exact: true }).click();
	await settings.getByRole('button', { name: /^Rules overview/ }).click();
	await page.locator('.admin-center-stage h1').getByText('Rules overview', { exact: true }).waitFor();
	await says(page, 'join_mode', 'Anybody can make one');
	await says(page, 'desk_before_sign_in', 'Visible to anyone, also before sign-in');
	await says(page, 'report_handling', 'Moderators, admins and the owner');
	await says(page, 'ai_chain_depth', '10');
	const list = (await api('/admin/server-rules', { token: owner.token })).body;
	assert.equal(await page.locator('.rules [data-rule]').count(), list.rules.length, 'one row per rule');
	assert.equal(await page.locator('.rules .w-tag').count(), 0, 'nothing is changed on a new server');
	assert.equal(await page.locator('.rules :is(input, select, textarea, [role=switch])').count(), 0, 'the page changes nothing');

	// Every link leads to a page that opens, and "Settings" opens its tab.
	const places = await page.locator('.rules [data-rule] .w-srow__control button').evaluateAll((buttons) => [...new Set(buttons.map((button) => button.textContent.trim()))]);
	assert.ok(places.length >= 8, places.join(', '));
	for (const place of places) {
		await page.locator('.rules [data-rule] .w-srow__control button').getByText(place, { exact: true }).first().click();
		const [area, name] = place.split(' › ');
		if (area === 'Settings') {
			await settings.getByRole('tab', { name, exact: true, selected: true }).waitFor();
			await page.keyboard.press('Escape');
			await settings.waitFor({ state: 'hidden' });
		} else {
			await page.locator('.admin-center-stage h1').getByText(name, { exact: true }).waitFor();
			await page.locator('.admin-center-stage nav button').nth(1).click();
		}
		await page.locator('.rules').waitFor();
	}

	// A change made there shows as soon as Settings closes, not at the next half minute.
	await row(page, 'join_mode').getByRole('button').click();
	await settings.getByText('Invite only', { exact: true }).click();
	await settings.getByText('Saved. It applies to the next person who tries to join.').waitFor();
	await page.keyboard.press('Escape');
	await row(page, 'join_mode').locator('.value strong').getByText('Only with an invitation', { exact: true }).waitFor({ timeout: 5000 });
	assert.equal((await api('/admin/policies/auth_policy', { method: 'POST', token: owner.token, body: { mode: 'open', allowGuest: false, allowRegister: true, emailVerifyRequired: false } })).status, 200);

	// ── Every width and language ───────────────────────────────────────────
	const languages = await page.evaluate(async () => (await import('/src/lib/i18n/index.ts')).getAvailableLocales().map(({ code }) => code));
	const fits = async (selector, name) => {
		const wide = await page.evaluate(() => { const node = document.querySelector('.admin-content-inner'); return node.scrollWidth - node.clientWidth; });
		assert.ok(wide <= 1, `${name} is ${wide}px too wide`);
		const text = await page.locator(selector).first().innerText();
		assert.ok(!/\b(rules_overview|policy_switch|mod|fmp|admin_nav)\.[a-z_]+/.test(text), `${name} shows a text key`);
		assert.ok(!/\{[a-z]+\}|undefined|NaN/.test(text), `${name} shows a hole in a sentence`);
	};
	for (const [width, height] of [[1440, 1000], [390, 844], [320, 740]]) {
		await page.setViewportSize({ width, height });
		for (const language of languages) {
			await setLanguage(page, language);
			for (const [section, selector] of [['rules', '.rules'], ['moderation', '[data-setting=report-handling]'], ['branding', '[data-setting=desk-visibility]']]) {
				await adminPage(page, section);
				await page.locator(selector).first().waitFor();
				await page.locator(`${selector} [role=status]`).first().waitFor({ state: 'detached' }).catch(() => {});
				await page.waitForTimeout(400); // the server limits how often one person may ask
				await fits(selector, `${section} at ${width}px in ${language}`);
				await picture(page.locator(selector).first(), `${section}-${width}-${language}`);
			}
		}
	}
	await setLanguage(page, 'en');
	await page.setViewportSize({ width: 1440, height: 1000 });

	// ── The Reference Desk before sign-in ──────────────────────────────────
	assert.ok((await deskFields()).includes('deskWelcomeText'), 'a visitor reads the desk on a new server');
	await adminPage(page, 'branding');
	const desk = page.locator('[data-setting=desk-visibility]');
	await desk.getByText('Visible to anyone').waitFor();
	await desk.getByRole('switch').click();
	await desk.getByText('Saved.', { exact: true }).waitFor();
	await desk.getByText('only to people signed in').waitFor();
	assert.equal(await desk.getByRole('switch').evaluate((node) => node === document.activeElement), true, 'the keyboard stays on the switch');
	assert.deepEqual(await deskFields(), [], 'a visitor gets nothing of the desk');
	assert.ok((await deskFields(member.token)).includes('deskWelcomeText'));
	// A member's own app still has it, because it now says who asks.
	const asMember = await open(member);
	await asMember.waitForFunction(() => Object.values(localStorage).some((value) => value.includes('Fixture welcome text')));
	// An older answer, asked before the sign-in, comes in last: it does not take the desk away again.
	let held = 0;
	await asMember.route('**/api/public/frontend-app-metadata', async (route) => {
		if (++held > 1) return route.continue();
		const { authorization, ...headers } = route.request().headers();
		const response = await route.fetch({ headers });
		await new Promise((resolve) => setTimeout(resolve, 1500));
		await route.fulfill({ response });
	});
	await asMember.evaluate(async () => {
		const { recordSuccessfulServerConnection } = await import('/src/lib/savedServerActions.ts');
		recordSuccessfulServerConnection();
		await new Promise((resolve) => setTimeout(resolve, 300));
		recordSuccessfulServerConnection();
	});
	await asMember.waitForTimeout(2200);
	assert.ok(held >= 2);
	assert.ok(await asMember.evaluate(() => Object.values(localStorage).some((value) => value.includes('Fixture welcome text'))), 'the newer answer stays');
	await adminPage(asMember, 'rules');
	await asMember.waitForTimeout(500);
	assert.equal(await asMember.locator('.rules').count(), 0, 'a member has no Rules overview');
	await asMember.context().close();

	// ── Who handles reports, live ──────────────────────────────────────────
	const rooms = (await api('/channels', { token: owner.token })).body;
	const channelId = (Array.isArray(rooms) ? rooms : rooms.channels)[0].id;
	const asModerator = await open(moderator);
	// One report for the inbox: what it says does not matter here, so it is added to the server's list.
	let answered = null, holdOne = false;
	await asModerator.route('**/api/server-center/reports', async (route) => {
		const response = await route.fetch();
		const body = await response.json();
		answered = body.youMayHandleReports;
		if (holdOne) { holdOne = false; await new Promise((resolve) => setTimeout(resolve, 2000)); }
		body.reports = [{ id: 'fixture', source: 'user_report', channelId, messageId: 'm', messageSnapshot: 'Fixture text', messageWasDeleted: false,
			authorUserId: member.id, authorUsername: member.name, reporterUserId: owner.id, reporterUsername: owner.name, reason: 'spam', comment: null,
			createdAt: '2026-12-01T00:00:00Z', status: 'open', assignedToUserId: null, assignedToUsername: null, resolution: null, staffComments: [] }];
		await route.fulfill({ response, json: body });
	});
	await adminPage(asModerator, 'moderation');
	const inbox = asModerator.locator('.mod-center');
	await inbox.getByRole('button', { name: 'Take case' }).waitFor();
	assert.equal(await asModerator.locator('[data-setting=report-handling]').count(), 0, 'a moderator does not see the switch');
	assert.equal(await asModerator.locator('.admin-center-stage nav button').getByText('Rules overview').count(), 0);

	const asAdmin = await open(admin);
	await adminPage(asAdmin, 'moderation');
	const readOnly = asAdmin.locator('[data-setting=report-handling]');
	await readOnly.getByText('Only the server owner changes this.').waitFor();
	assert.equal(await readOnly.getByRole('switch').isDisabled(), true);
	await readOnly.locator('[role=switch][aria-checked=true]').waitFor(); // off until the server has said how it is

	await adminPage(page, 'moderation');
	const handling = page.locator('[data-setting=report-handling]');
	await handling.getByRole('switch').and(page.locator(':enabled')).waitFor();
	// One read is already on its way with the older answer when the owner switches.
	holdOne = true;
	await adminPage(asModerator, 'users');
	await adminPage(asModerator, 'moderation');
	await asModerator.waitForTimeout(400);
	await handling.getByRole('switch').click();
	await handling.getByText('Saved.', { exact: true }).waitFor();
	// Nobody reloads: the moderator's inbox and the admin's switch follow by themselves.
	await inbox.locator('[data-note=admins-handle]').waitFor();
	assert.equal(answered, false);
	await asModerator.waitForTimeout(2200);
	assert.equal(await inbox.locator('[data-note=admins-handle]').count(), 1, 'the older answer does not bring the buttons back');
	for (const name of ['Take case', 'Resolve', 'Dismiss', 'Take action']) assert.equal(await inbox.getByRole('button', { name, exact: true }).count(), 0, name);
	await inbox.getByRole('button', { name: /Staff comments/ }).click();
	await inbox.locator('textarea').waitFor();
	await picture(inbox, 'moderator-inbox-admins-only');
	await asAdmin.waitForFunction(() => document.querySelector('[data-setting=report-handling] [role=switch]')?.getAttribute('aria-checked') === 'false');

	// An admin's own overview: what they may not change says so.
	await adminPage(asAdmin, 'rules');
	await says(asAdmin, 'report_handling', 'Admins and the owner; moderators read and comment');
	await row(asAdmin, 'report_handling').getByText('You can see it but not change it.').waitFor();
	assert.equal(await row(asAdmin, 'join_mode').getByText('You can see it but not change it.').count(), 0);
	await picture(asAdmin.locator('.rules'), 'rules-admin');

	// ── The owner's page after the two changes ─────────────────────────────
	await adminPage(page, 'rules');
	await says(page, 'desk_before_sign_in', 'Only people signed in, guests included');
	await says(page, 'report_handling', 'Admins and the owner; moderators read and comment');
	assert.equal(await page.locator('.rules [data-rule] .w-tag').count(), 2, 'exactly the two changed rules are marked');

	// ── A settings file that cannot be read ────────────────────────────────
	if (server.data) {
		const file = join(server.data, 'admin_policies.json');
		const kept = await readFile(file);
		await writeFile(file, 'not json');
		await refresh(page);
		await page.locator('.rules [role=alert]').getByText('admin_policies.json').waitFor();
		await page.locator('.rules [role=alert]').getByText('no setting can be saved').waitFor();
		await says(page, 'join_mode', 'Nobody can make one');
		await says(page, 'desk_before_sign_in', 'Only people signed in, guests included');
		await says(page, 'bots_paused', 'All paused');
		await row(page, 'join_mode').getByText('The settings file cannot be read.').waitFor();
		await picture(page.locator('.rules'), 'rules-unreadable');
		await adminPage(page, 'moderation');
		await handling.getByRole('alert').waitFor();
		assert.equal(await handling.getByRole('switch').isDisabled(), true);
		await adminPage(page, 'rules');
		// Only the owner can start the settings again, and only with the password.
		await adminPage(asAdmin, 'moderation');
		await adminPage(asAdmin, 'rules');
		await asAdmin.locator('.rules [role=alert]').getByText('admin_policies.json').first().waitFor();
		assert.equal(await asAdmin.locator('.rules').getByRole('button', { name: 'Start again' }).count(), 0, 'an admin has no Start again');
		const startAgain = async (password) => {
			await page.locator('.rules [role=alert]').getByRole('button', { name: 'Start again' }).click();
			const question = page.getByRole('alertdialog', { name: 'Start the server settings again?' });
			await question.locator('input[type=password]').fill(password);
			await picture(question, 'rules-start-again');
			await question.getByRole('button', { name: 'Start again', exact: true }).click();
			await question.waitFor({ state: 'hidden' });
		};
		await startAgain('not the password');
		await page.locator('.rules [role=alert]').getByText('That password is not right').waitFor();
		assert.equal(await readFile(file, 'utf8'), 'not json');
		await startAgain(PASSWORD);
		await page.locator('.rules [role=alert]').first().waitFor({ state: 'detached' });
		await says(page, 'join_mode', 'Closed');
		await says(page, 'bots_paused', 'All paused');
		await picture(page.locator('.rules'), 'rules-started-again');
		assert.ok((await readdir(server.data)).some((name) => name.startsWith('admin_policies.json.damaged-')), 'a copy is kept');
		await writeFile(file, kept);
		await refresh(page);
		await says(page, 'join_mode', 'Anybody can make one');
		assert.equal(await page.locator('.rules [role=alert]').count(), 0);

		// ── A settings file that was there and is gone ───────────────────────
		const saved = await api('/server-center/rules', { token: owner.token, method: 'PUT', body: { text: 'Be kind', requireAckBeforePosting: false, materialChange: false } });
		assert.equal(saved.status, 200);
		await server.restart();
		await server.restart((data) => rm(join(data, 'server_center.json')));
		assert.equal((await api('/channels', { token: owner.token })).status, 200, 'the owner is let in');
		assert.notEqual((await api('/channels', { token: admin.token })).status, 200, 'nobody else is');
		await page.reload({ waitUntil: 'domcontentloaded' });
		await adminPage(page, 'rules');
		const gone = page.locator('.rules [role=alert]').filter({ hasText: 'server_center.json' });
		await gone.getByText('Only the owner can come in now').waitFor();
		await picture(gone, 'rules-file-gone');
		await gone.getByRole('button', { name: 'Go on without it' }).click();
		const question = page.getByRole('alertdialog', { name: 'Go on without this file?' });
		await question.getByText('older than 24 hours').waitFor();
		await question.locator('input[type=password]').fill(PASSWORD);
		await picture(question, 'rules-go-on-without');
		await question.getByRole('button', { name: 'Go on without it', exact: true }).click();
		await gone.waitFor({ state: 'detached' });
		assert.equal((await api('/channels', { token: admin.token })).status, 200, 'everybody comes in again');
	}

	// The server stops answering: the last rows stay and are said to be old.
	await page.route('**/api/admin/server-rules', (route) => route.abort());
	await refresh(page);
	await page.locator('.rules [role=alert]').getByText('may be out of date').waitFor();
	await says(page, 'join_mode', 'Anybody can make one');
	console.log(`PASS: rules overview, desk switch and report switch at three widths in ${languages.join(', ')}`);
} finally {
	await browser?.close();
	await vite?.close();
	await server.stop();
}
