// A new server from nothing: the first account, then the owner's first-time set-up through every part,
// with the keyboard alone, a wrong password, a reload in the middle, a second device, an admin, every
// language at desktop and phone width, and closing it when the server cannot note that. It starts empty
// servers of its own with made-up accounts. WABI_SMOKE_SCREENSHOTS names a folder for pictures.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createServer } from './browser-check-setup.mjs';
import { emptyServer } from './disposable-server.mjs';
import { waitForAppShell } from './smoke-shell.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const pictures = process.env.WABI_SMOKE_SCREENSHOTS;
if (pictures) await mkdir(pictures, { recursive: true });
const PASSWORD = 'Local-fixture-only-3200!';
const [server, other] = await Promise.all([emptyServer(), emptyServer()]);
let browser, vite;

async function api(path, { token, method = 'GET', body, origin = server.origin } = {}) {
	const response = await fetch(`${origin}/api${path}`, {
		method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
		body: body === undefined ? undefined : JSON.stringify(body)
	});
	return { status: response.status, body: await response.json().catch(() => null) };
}
const register = async (username, origin) => {
	const { status, body } = await api('/auth/register', { method: 'POST', body: { username, password: PASSWORD }, origin });
	assert.equal(status, 200, `register ${username}`);
	return { id: body.user.id, name: body.user.username, token: body.accessToken };
};
const policies = async () => JSON.parse(await readFile(join(server.data, 'admin_policies.json'), 'utf8'));

try {
	process.env.VITE_SOCKET_URL = server.origin;
	process.env.VITE_WABI_LOCAL_MOCK = '0';
	vite = await createServer({ root, server: { host: '127.0.0.1', port: 0, open: false } });
	await vite.listen();
	const address = `http://127.0.0.1:${vite.httpServer.address().port}`;
	browser = await chromium.launch({ executablePath: process.env.WABI_SMOKE_CHROMIUM_PATH || undefined });

	async function newPage(viewport = { width: 1280, height: 900 }) {
		const context = await browser.newContext({ viewport, deviceScaleFactor: pictures ? 2 : 1 });
		const page = await context.newPage();
		page.setDefaultTimeout(20_000);
		page.setDefaultNavigationTimeout(90_000);
		page.on('pageerror', (error) => { throw error; });
		return page;
	}
	/** Somebody who is signed in on this device. */
	async function signedIn(account, viewport, origin = server.origin) {
		const page = await newPage(viewport);
		await page.addInitScript(({ origin, account }) => {
			const scope = encodeURIComponent(origin);
			sessionStorage.setItem(`wabi_auth_token:${scope}`, account.token);
			localStorage.setItem(`wabi_username:${scope}`, account.name);
			localStorage.setItem(`wabi_db_user_id:${scope}`, String(account.id));
		}, { origin, account });
		return page;
	}
	const picture = async (page, name) => { if (pictures) await page.screenshot({ path: join(pictures, `${name}.png`), animations: 'disabled' }); };
	const setLanguage = (page, code) => page.evaluate(async (code) => (await import('/src/lib/i18n/index.ts')).setAppLocale(code), code);
	const setup = (page) => page.locator('.owner-setup');
	const offer = (page) => page.locator('.admin-setup-waits');
	/** After a reload: back through the line in Admin, as the owner would. */
	const startAgain = async (page) => {
		await waitForAppShell(page);
		await adminOverview(page);
		await offer(page).getByRole('button', { name: 'Start set-up' }).click({ timeout: 60_000 });
	};
	const adminOverview = (page) => page.evaluate(async () => (await import('/src/lib/adminNavigationState.ts')).openAdminSection('overview'));
	const tab = (page, id) => setup(page).locator(`[role=tab][id$="-tab-${id}"]`);
	const panel = (page) => setup(page).locator('[role=tabpanel]:not([hidden])');
	const rule = (page, name) => panel(page).getByRole('group', { name });
	const status = async (page, id, words) => { await tab(page, id).locator('.part-status').getByText(words, { exact: true }).waitFor(); };
	const button = (page, name) => setup(page).getByRole('button', { name, exact: true });
	const focused = (page) => page.evaluate(() => document.activeElement?.textContent?.trim().slice(0, 60) ?? '');

	// ---- From nothing: the first account, made on the sign-in screen -------------------------------
	const page = await newPage();
	await page.goto(address, { waitUntil: 'networkidle' });
	const fields = page.locator('.wizard input[type=password]');
	await fields.first().waitFor({ timeout: 60_000 });
	await page.locator('.wizard input[autocomplete=name]').fill('first_owner');
	await fields.nth(0).fill(PASSWORD);
	await fields.nth(1).fill(PASSWORD);
	await page.locator('.wizard button[type=submit]').click();
	await page.locator('.join-policy-options').waitFor();
	await page.locator('.login-submit').click();
	// It never opens by itself: the owner lands in the first room, and Admin offers it.
	await waitForAppShell(page, { timeout: 90_000 });
	await page.locator('.composer__input').waitFor();
	await page.waitForTimeout(2000);
	assert.equal(await setup(page).count(), 0, 'nothing jumps up');
	assert.equal(await page.locator('.server-hub').count(), 0, 'Welcome is for the people who join the owner');
	await picture(page, 'desktop-0-first-room');
	await adminOverview(page);
	await offer(page).getByText('the server works either way', { exact: false }).waitFor({ timeout: 60_000 });
	await picture(page, 'desktop-0-offered-in-admin');
	await offer(page).getByRole('button', { name: 'Start set-up' }).click();
	await setup(page).getByRole('heading', { name: 'First-time set-up' }).waitFor();
	await setup(page).getByRole('tab').first().waitFor();
	assert.equal(await setup(page).getByRole('tab').count(), 8);
	await setup(page).getByText('8 parts.', { exact: false }).waitFor();
	await setup(page).getByText('Settings › Admin › Rules overview, then “Review set-up choices”', { exact: false }).waitFor();
	assert.equal(await page.locator('.admin-sidebar, .chat-surface').count(), 0, 'one thing on the screen');
	await picture(page, 'desktop-1-first-look');
	const login = await api('/auth/login', { method: 'POST', body: { username: 'first_owner', password: PASSWORD } });
	const owner = { id: login.body.user.id, name: 'first_owner', token: login.body.accessToken };

	// ---- With the keyboard alone ------------------------------------------------------------------
	assert.equal(await focused(page), 'First-time set-up', 'the keyboard starts at the title');
	for (const stop of [/^Finish set-up/, /^Skip set-up/, /^1\. Rooms and roles/]) {
		await page.keyboard.press('Tab');
		assert.match(await focused(page), stop);
	}
	await page.keyboard.press('ArrowUp');
	assert.match(await focused(page), /^8\. If you lose/, 'the arrows go round');
	await page.keyboard.press('Home');
	await page.keyboard.press('ArrowDown');
	await page.keyboard.press('ArrowDown');
	assert.match(await focused(page), /^3\. Moderators/);
	assert.equal(await tab(page, 'community').getAttribute('aria-selected'), 'true', 'an arrow moves, it does not open');
	await page.keyboard.press('Enter');
	assert.equal(await focused(page), '3 of 8: Moderators');
	assert.equal(await tab(page, 'moderators').getAttribute('aria-label'), 'Part 3 of 8: Moderators, looked at');
	await page.keyboard.press('Escape');
	assert.ok(await setup(page).isVisible());
	await page.keyboard.press('Tab'); // the choices are one stop
	await page.keyboard.press('ArrowUp');
	await status(page, 'moderators', 'not saved yet');
	await button(page, 'Undo my changes').press('Enter');
	await status(page, 'moderators', 'looked at');

	// ---- Three rules, a wrong password, then the right one ----------------------------------------
	await tab(page, 'admins').click();
	await rule(page, 'Who may delete channels').getByLabel('The owner and admins').check();
	await rule(page, 'Word filters on what admins write').getByLabel('A match is refused').check();
	assert.equal(await panel(page).locator('input[type=password]').count(), 0, 'no password for these two');
	await rule(page, 'Admins can act on other admins').getByLabel('On').check();
	await panel(page).getByText('Needed for: Admins can act on other admins.', { exact: false }).waitFor();
	await panel(page).getByText('Once demoted to Moderator or Member', { exact: false }).waitFor();
	const before = await policies();
	await panel(page).locator('input[type=password]').fill('not the password');
	await button(page, 'Save this part').click();
	const alert = panel(page).getByRole('alert');
	await alert.getByText('That password is not right').waitFor();
	await alert.getByText('Nothing in this part was saved: Admins can act on other admins; Who may delete channels; Word filters on what admins write.').waitFor();
	assert.deepEqual(await policies(), before);
	assert.equal(await panel(page).locator('input[type=password]').evaluate((input) => input === document.activeElement && input.value === ''), true);
	await picture(page, 'desktop-2-wrong-password');

	// One of them fails after another was saved.
	await page.route('**/api/admin/policies/channel_deletion', (route) => route.request().method() === 'POST' ? route.fulfill({ status: 503, json: { error: 'fixture' } }) : route.continue());
	await panel(page).locator('input[type=password]').fill(PASSWORD);
	await button(page, 'Save this part').click();
	await alert.getByText('Not everything in this part was saved').waitFor();
	await alert.getByText('Saved: Admins can act on other admins.').waitFor();
	await alert.getByText('Not saved: Who may delete channels; Word filters on what admins write.').waitFor();
	await picture(page, 'desktop-3-stopped-in-the-middle');
	await page.unroute('**/api/admin/policies/channel_deletion');
	assert.equal(await panel(page).locator('input[type=password]').count(), 0, 'what is left needs no password');
	await button(page, 'Save this part').click();
	await status(page, 'admins', 'saved');
	assert.equal(await focused(page), '3 of 8: Moderators', 'saving goes on to the next part');
	const saved = await policies();
	assert.deepEqual([saved.staff_peer_actions.adminsOnAdmins, saved.channel_deletion.adminsMayDelete, saved.safety_rules_for_admins.mode], [true, true, 'block']);

	// ---- A reload in the middle, and a second device ----------------------------------------------
	await page.reload({ waitUntil: 'networkidle' });
	await startAgain(page);
	await tab(page, 'admins').click({ timeout: 60_000 });
	await rule(page, 'Who may delete channels').waitFor();
	assert.ok(await rule(page, 'Who may delete channels').getByLabel('The owner and admins').isChecked(), 'the choices start on what holds now');
	const second = await signedIn(owner);
	await second.goto(address, { waitUntil: 'networkidle' });
	await startAgain(second);
	await tab(second, 'guests').click();
	await rule(second, 'Guests may use their own picture and banner').getByLabel('Off').check();
	await tab(page, 'guests').click();
	await rule(page, 'Guests may use their own picture and banner').getByLabel('Off').check();
	await button(page, 'Save this part').click();
	await status(page, 'guests', 'saved');
	await button(second, 'Save this part').click();
	await panel(second).getByRole('alert').getByText('Changed somewhere else meanwhile: Guests may use their own picture and banner').waitFor();
	await status(second, 'guests', 'looked at');

	// ---- The two editors ---------------------------------------------------------------------------
	// What rooms are for AI accounts, and who may mark one, in the Bots part.
	await tab(page, 'bots').click();
	await panel(page).getByText('5 of 8: Bots and AI').waitFor();
	const rooms = rule(page, 'Rooms without their own AI setting');
	const marking = rule(page, 'Who may mark rooms as human or AI spaces');
	const aiSpaces = async () => { const { body } = await api('/server-center/ai-spaces', { token: owner.token }); return [body.default, body.adminsMayMark]; };
	assert.ok(await rooms.getByLabel('AI space').isChecked() && await marking.getByLabel('The owner and admins').isChecked(), 'both start on what holds today');
	await button(page, 'Keep as it is, next part').click();
	await status(page, 'bots', 'kept as it is');
	assert.ok(!existsSync(join(server.data, 'ai_spaces.json')) && !('ai_space_marking' in await policies()), 'keeping it writes nothing');
	await tab(page, 'bots').click();
	await rooms.getByLabel('Human space').check();
	await rooms.getByText('Every room without a mark of its own becomes a human space').waitFor();
	await marking.getByLabel('The owner alone').check();
	assert.deepEqual(await aiSpaces(), ['ai', true], 'nothing is saved by choosing');
	await picture(page, 'desktop-4-ai-spaces');
	await button(page, 'Save this part').click();
	await status(page, 'bots', 'saved');
	assert.deepEqual(await aiSpaces(), ['human', false]);
	assert.equal(await focused(page), '6 of 8: Rules for members');
	await panel(page).locator('textarea').fill('Be kind to each other.');
	await status(page, 'rules', 'not saved yet');
	await button(page, 'Next part').click();
	assert.equal(await panel(page).getByText('Admins can act on other admins').count(), 0, 'that rule is in the Admins part only');
	await button(page, 'Add role').or(setup(page).getByRole('button', { name: /add.*role/i })).first().click();
	await panel(page).locator('.role-row input').first().fill('Fixture team');
	await status(page, 'roles', 'not saved yet');
	await button(page, 'Skip set-up').click();
	await setup(page).getByText('Not saved yet: Rules for members, Roles.').waitFor();
	assert.equal(await focused(page), 'Go back');
	await picture(page, 'desktop-4-unsaved-question');
	await button(page, 'Go back').click();
	assert.equal(await panel(page).locator('textarea').inputValue(), 'Be kind to each other.', 'a draft stays while other parts are open');
	await button(page, 'Publish rules').click();
	await status(page, 'rules', 'saved');
	await tab(page, 'roles').click();
	await button(page, 'Save roles').click();
	await status(page, 'roles', 'saved');
	assert.equal((await api('/server-center/community-roles', { token: owner.token })).body.roles[0].name, 'Fixture team');
	// The way back in after losing the password: offered, and nothing happens when it is passed by.
	await button(page, 'Next part').click();
	assert.equal(await focused(page), '8 of 8: If you lose your password');
	await panel(page).getByText('You have no recovery codes.').waitFor();
	await button(page, 'Go to the summary').click();
	await setup(page).getByText('Who may add a machine that carries calls: The owner and admins. Stricter: The owner alone.').waitFor();
	assert.equal(await setup(page).getByText('Guests may use their own picture and banner:', { exact: false }).count(), 0, 'what was changed is no default any more');
	await picture(page, 'desktop-5-summary');

	// ---- Every part in every language, wide and narrow ---------------------------------------------
	const languages = await page.evaluate(async () => (await import('/src/lib/i18n/index.ts')).getAvailableLocales().map(({ code }) => code));
	assert.deepEqual([...languages].sort(), ['en', 'es', 'th']);
	for (const [name, viewport] of [['desktop', { width: 1280, height: 900 }], ['phone', { width: 390, height: 844 }], ['narrow', { width: 320, height: 640 }]]) {
		await second.setViewportSize(viewport);
		for (const code of languages) {
			await setLanguage(second, code);
			for (const id of ['community', 'admins', 'moderators', 'guests', 'bots', 'rules', 'roles', 'recovery', 'summary']) {
				if (id === 'summary') await setup(second).locator('.leave button').first().click(); else await tab(second, id).click();
				const found = await setup(second).evaluate((screen) => ({
					wide: [...screen.querySelectorAll('*')].filter((element) => element.getClientRects().length && element.getBoundingClientRect().right > screen.getBoundingClientRect().left + screen.clientWidth + 1).map((element) => `${element.tagName}.${element.className}`).slice(0, 3),
					sideways: screen.scrollWidth > screen.clientWidth,
					keys: screen.textContent.match(/\b(owner_setup|recovery_codes|rules_overview|ai_space|rnp|ast|bot_blob|acn|infra|mod)\.[a-z_]+/g),
					small: [...screen.querySelectorAll('[role=tab]')].filter((element) => element.getBoundingClientRect().height < 44).length
				}));
				assert.deepEqual(found, { wide: [], sideways: false, keys: null, small: 0 }, `${name} ${code} ${id}`);
				if (name !== 'narrow' && (code === 'en' || id === 'admins')) await picture(second, `${name}-${code}-${id}`);
			}
		}
		await setLanguage(second, 'en');
	}

	// ---- An admin and a member are told nothing -----------------------------------------------------
	const [admin, member] = [await register('admin_fixture'), await register('member_fixture')];
	const stepup = await api('/auth/stepup', { method: 'POST', token: owner.token, body: { password: PASSWORD } });
	await page.evaluate(async ({ id, stepupToken }) => {
		const { socket } = await import('/src/lib/socket.ts');
		let connection; socket.subscribe((value) => { connection = value; })();
		await new Promise((resolve, reject) => {
			connection.once('assign-role-success', resolve);
			connection.once('assign-role-error', (answer) => reject(new Error(answer.error)));
			connection.emit('assign-role', { requestId: 'admin', targetUserId: id, roleName: 'Admin', stepupToken });
		});
	}, { id: admin.id, stepupToken: stepup.body.stepupToken });
	for (const [who, account] of [['admin', admin], ['member', member]]) {
		assert.ok(!('ownerSetupPending' in (await api('/server-center/reception', { token: account.token })).body), who);
		assert.equal((await api('/server-center/owner-setup/done', { method: 'POST', token: account.token, body: {} })).status, 403, who);
	}
	const adminPage = await signedIn(admin);
	await adminPage.goto(address, { waitUntil: 'networkidle' });
	await waitForAppShell(adminPage);
	await adminPage.evaluate(async () => (await import('/src/lib/adminNavigationState.ts')).openOwnerSetup('first'));
	await adminPage.locator('.rules [data-rule]').first().waitFor();
	assert.equal(await setup(adminPage).count(), 0, 'an admin gets the Rules overview, even when the app is told to open the set-up');
	assert.equal(await adminPage.getByRole('button', { name: 'Review set-up choices' }).count(), 0);
	await adminPage.context().close();

	// ---- Closing works when the server cannot note it, and once it can, it stays closed --------------
	await page.route('**/owner-setup/done', (route) => route.abort());
	await button(page, 'Close set-up').click();
	await page.locator('.admin-center-stage nav').waitFor();
	await page.getByText('so Admin may offer it once more', { exact: false }).waitFor();
	assert.equal(await offer(page).count(), 0);
	await page.unroute('**/owner-setup/done');
	await page.reload({ waitUntil: 'networkidle' });
	await waitForAppShell(page);
	await adminOverview(page);
	await offer(page).waitFor({ timeout: 60_000 });
	assert.equal(await setup(page).count(), 0);
	const noted = page.waitForResponse((response) => response.url().endsWith('/owner-setup/done'));
	await offer(page).getByRole('button', { name: 'Skip set-up' }).click();
	await offer(page).waitFor({ state: 'detached' });
	assert.equal((await noted).status(), 200);
	await picture(page, 'desktop-6-skipped');
	// The other device finishes too, without harm.
	await button(second, 'Close set-up').click();
	await setup(second).waitFor({ state: 'detached' });
	await page.reload({ waitUntil: 'networkidle' });
	await waitForAppShell(page);
	await adminOverview(page);
	await page.waitForTimeout(1500);
	assert.equal(await offer(page).count(), 0, 'offered only until it is finished or skipped');

	// ---- Back to it from the Rules overview ---------------------------------------------------------
	const rulesPage = (target) => target.evaluate(async () => (await import('/src/lib/adminNavigationState.ts')).openAdminSection('rules'));
	await rulesPage(page);
	await button(page, 'Review set-up choices').or(page.getByRole('button', { name: 'Review set-up choices' })).first().click();
	await setup(page).getByRole('heading', { name: 'Review set-up choices' }).waitFor();
	await tab(page, 'admins').click();
	assert.ok(await rule(page, 'Admins can act on other admins').getByLabel('On').isChecked());
	await picture(page, 'desktop-7-review');
	await button(page, 'Close set-up').click();
	await page.locator('.rules [data-rule]').first().waitFor();

	// Another device puts a rule back to its default: the choice that holds now is marked.
	await page.getByRole('button', { name: 'Review set-up choices' }).click();
	await tab(page, 'guests').click();
	const pictureRule = rule(page, 'Guests may use their own picture and banner');
	await pictureRule.getByLabel('On').check();
	assert.equal((await api('/admin/policies/guest_profile_images', { method: 'POST', token: owner.token, body: { guestImagesAllowed: true } })).status, 200);
	await button(page, 'Save this part').click();
	await panel(page).getByRole('alert').getByText('Changed somewhere else meanwhile', { exact: false }).waitFor();
	assert.match(await pictureRule.locator('label').filter({ hasText: 'On' }).first().innerText(), /Default[\s\S]*Now/);

	// Closed while a part is being saved: what was not sent yet stays unsent.
	await tab(page, 'admins').click();
	await rule(page, 'Who may delete channels').getByLabel('The owner alone').check();
	const untouched = await policies();
	let answerRules;
	const rulesHeld = new Promise((resolve) => { answerRules = resolve; });
	await page.route('**/api/admin/server-rules', async (route) => { await rulesHeld; await route.continue().catch(() => {}); });
	await button(page, 'Save this part').click();
	await button(page, 'Close set-up').click();
	await setup(page).getByText('Saving is under way.', { exact: false }).waitFor();
	await picture(page, 'desktop-7-closing-while-saving');
	await button(page, 'Close without saving these').click();
	await setup(page).waitFor({ state: 'detached' });
	answerRules();
	await page.waitForTimeout(1500);
	assert.deepEqual(await policies(), untouched, '"Close without saving these" saves nothing');
	await page.unroute('**/api/admin/server-rules');
	await rulesPage(page);
	await page.locator('.rules [data-rule]').first().waitFor();

	// The settings file cannot be read: it says so, saves nothing, and closes.
	const file = join(server.data, 'admin_policies.json');
	const good = await readFile(file);
	await writeFile(file, 'not json');
	await page.getByRole('button', { name: 'Review set-up choices' }).click();
	await setup(page).getByText('The server cannot read its settings file').waitFor();
	await tab(page, 'admins').click();
	assert.equal(await panel(page).locator('fieldset:not(:disabled)').count(), 0);
	await tab(page, 'bots').click();
	assert.equal(await panel(page).locator('fieldset:not(:disabled)').count(), 1, 'what rooms are is in a file of its own');
	await picture(page, 'desktop-8-unreadable-settings');
	await button(page, 'Close set-up').click();
	await page.locator('.rules .top').waitFor();
	await writeFile(file, good);

	// Only the AI settings cannot be read: the rest of the set-up goes on.
	const aiFile = join(server.data, 'ai_spaces.json');
	const goodAi = await readFile(aiFile);
	await writeFile(aiFile, 'not json');
	await page.getByRole('button', { name: 'Review set-up choices' }).click();
	await tab(page, 'bots').click();
	await panel(page).getByText('They can be reset under Admin › AI.', { exact: false }).waitFor();
	assert.equal(await setup(page).getByText('The server cannot read its settings file').count(), 0);
	assert.equal(await panel(page).locator('fieldset:not(:disabled)').count(), 2);
	await picture(page, 'desktop-9-unreadable-ai-settings');
	await button(page, 'Close set-up').click();
	await page.locator('.rules .top').waitFor();
	await writeFile(aiFile, goodAi);

	// The rules cannot be loaded at all: try again, or close.
	await page.route('**/api/admin/server-rules', (route) => route.fulfill({ status: 500, json: {} }));
	await page.getByRole('button', { name: 'Review set-up choices' }).click();
	await setup(page).getByText('The rules could not be loaded').waitFor();
	await button(page, 'Close set-up').click();
	await setup(page).waitFor({ state: 'detached' });
	await page.unroute('**/api/admin/server-rules');

	// ---- Another saved server in the middle ---------------------------------------------------------
	const elsewhere = await register('other_owner', other.origin);
	await rulesPage(page);
	await page.getByRole('button', { name: 'Review set-up choices' }).click();
	await tab(page, 'bots').click();
	await rule(page, 'Bots can download a file by its fingerprint').getByLabel('Off').check();
	let sent = 0;
	page.on('request', (request) => { if (request.method() === 'POST' && /policies|owner-setup/.test(request.url())) sent += 1; });
	await page.evaluate(async (origin) => (await import('/src/lib/serverUrl.ts')).setConfiguredServerUrl(origin, false), other.origin);
	await setup(page).waitFor({ state: 'detached' });
	await page.getByText('The set-up closed because the server or account changed.', { exact: false }).waitFor();
	assert.equal(sent, 0, 'nothing is sent anywhere when the server changes');
	assert.equal((await api('/server-center/reception', { token: elsewhere.token, origin: other.origin })).body.ownerSetupPending, true, 'the other server still has its own set-up to offer');

	// ---- A server set up by an older version is not interrupted ---------------------------------------
	const older = await signedIn(owner);
	await older.route('**/api/server-center/reception', async (route) => {
		const response = await route.fetch();
		const { ownerSetupPending, ...rest } = await response.json();
		assert.equal(ownerSetupPending, false);
		await route.fulfill({ response, json: rest });
	});
	await older.goto(address, { waitUntil: 'networkidle' });
	await waitForAppShell(older);
	await older.waitForTimeout(1000);
	assert.equal(await setup(older).count(), 0);
	// ---- A password typed for one server never goes to another --------------------------------------
	await older.evaluate(async () => (await import('/src/lib/adminNavigationState.ts')).openAdminSection('storage'));
	const downloads = older.locator('.policy-switch[data-setting]').filter({ hasText: 'fingerprint' });
	await downloads.getByRole('switch').click();
	await downloads.getByText('Saved', { exact: false }).waitFor();
	await downloads.getByRole('switch').click();
	await downloads.locator('input[type=password]').fill(PASSWORD);
	await older.evaluate(async (origin) => (await import('/src/lib/serverUrl.ts')).setConfiguredServerUrl(origin, false), other.origin);
	await downloads.locator('input[type=password]').waitFor({ state: 'detached' });

	// ---- "Plan them first": no rooms, and the plan for them comes next, as the sign-in page said --------
	const planner = await signedIn(elsewhere, undefined, other.origin);
	await planner.addInitScript((origin) => {
		sessionStorage.setItem('wabi.serverUrlSession', origin);
		if (!sessionStorage.getItem('planned-once')) { sessionStorage.setItem('planned-once', '1'); sessionStorage.setItem('wabi.planRooms', origin); }
	}, other.origin);
	await planner.goto(address, { waitUntil: 'domcontentloaded' });
	await setup(planner).getByRole('tab').first().waitFor({ timeout: 60_000 });
	await planner.reload({ waitUntil: 'domcontentloaded' });
	await planner.locator('.main-content .chat-surface').waitFor({ timeout: 60_000 });
	await planner.waitForTimeout(2000);
	assert.equal(await setup(planner).count(), 0, 'it comes once');

	// ---- The phone's Back leaves the set-up without deciding anything: Admin still offers it -------------
	const pocket = await signedIn(elsewhere, { width: 390, height: 844 }, other.origin);
	await pocket.addInitScript((origin) => sessionStorage.setItem('wabi.serverUrlSession', origin), other.origin);
	await pocket.goto(address, { waitUntil: 'domcontentloaded' });
	await startAgain(pocket);
	await setup(pocket).getByRole('tab').first().waitFor();
	await pocket.goBack();
	await setup(pocket).waitFor({ state: 'detached' });
	await offer(pocket).waitFor();
	await picture(pocket, 'phone-offered-in-admin');
	console.log('First-time set-up: every part, keyboard, languages, phone width, failures and other people passed.');
} finally {
	await browser?.close();
	await vite?.close();
	await Promise.all([server.stop(), other.stop()]);
}
