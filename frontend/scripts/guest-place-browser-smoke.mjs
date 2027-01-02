// What a guest sees of their place: until when it waits, that a reload and a new tab find it again, and
// how a password makes them a member. Against an empty server of its own with made-up people. A server that
// doesn't know about waiting places yet gets that part played by this check.
// WABI_SMOKE_SCREENSHOTS names a folder for pictures.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startApp } from './signed-in-page.mjs';
import { waitForState } from './office-state-wait.mjs';
import { waitForAppShell } from './smoke-shell.mjs';

const PASSWORD = 'Guest-fixture-only-77!';
const SECRET = 'ab'.repeat(32);
const sharp = process.env.WABI_SMOKE_SHARP === '1';
const app = await startApp(chromium);
try {
	const owner = await app.api.register('owner_fixture');
	assert.equal((await app.api('/admin/policies/auth_policy', { token: owner.token, body: { mode: 'open', allowGuest: true, allowRegister: true, emailVerifyRequired: false } })).status, 200);

	const context = await app.device({ deviceScaleFactor: sharp ? 2 : 1 });
	const errors = [];
	const watch = (page) => { page.setDefaultTimeout(20_000); page.on('pageerror', (error) => errors.push(error.message)); return page; };
	const page = watch(await context.newPage());
	await page.goto(app.address, { waitUntil: 'load' });
	await page.getByRole('button', { name: 'Continue as guest', exact: true }).click();
	await page.getByLabel('Guest display name').fill('Noor');
	await page.getByRole('button', { name: 'Join as guest' }).click();
	await waitForAppShell(page, { timeout: 90_000 });

	// ---- The line -----------------------------------------------------------------------------------
	const said = (page) => page.evaluate(async () => { let value; (await import('/src/lib/guestPlace.ts')).guestPlace.subscribe((now) => { value = now; })(); return value; });
	const me = (page) => page.evaluate(async () => { let value; (await import('/src/lib/socket.ts')).currentUser.subscribe((now) => { value = now; })(); return value; });
	const connected = (page) => waitForState(page, async () => { let value; (await import('/src/lib/socketConnectionState.ts')).connected.subscribe((now) => { value = now; })(); return value; });
	await connected(page);
	const real = Boolean(await said(page));
	const place = (page, joining) => real ? null : page.evaluate(async (joining) => {
		(await import('/src/lib/guestPlace.ts')).guestPlace.set({ waitsHours: 24, joining });
		(await import('/src/lib/authSession.ts')).setGuestLeavesForGood(false);
	}, joining);
	await place(page, 'open');
	const line = (page) => page.locator('.guest-place');
	const tomorrow = new Date(Date.now() + 24 * 3_600_000).toLocaleDateString('en', { weekday: 'long' });
	await line(page).getByText(`You're a guest. If you leave now, your place waits until ${tomorrow}`, { exact: false }).waitFor();
	const before = await me(page);
	await page.waitForTimeout(600);
	await app.picture(page, '1-line');
	for (const code of (await app.languages(page)).filter((code) => code !== 'en')) {
		await app.setLanguage(page, code);
		await app.picture(page, `1-line-${code}`);
	}
	await app.setLanguage(page, 'en');
	await app.resize(page, { width: 390, height: 844 });
	assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'the line fits a phone');
	assert.ok((await line(page).boundingBox()).height < 90, 'and stays a line');
	await app.picture(page, '1-line-phone');
	await app.resize(page, { width: 1280, height: 900 });

	// ---- A reload and a new tab find the same place ---------------------------------------------------
	// The new tab first: an older server deletes a guest who is gone for a moment.
	const second = watch(await context.newPage());
	await second.goto(app.address, { waitUntil: 'load' });
	await waitForAppShell(second, { timeout: 90_000 });
	await connected(second);
	assert.deepEqual([(await me(second)).dbUserId, (await me(second)).username], [before.dbUserId, 'Noor'], 'a new tab is, too');
	await place(second, 'open');
	await page.reload({ waitUntil: 'load' });
	await waitForAppShell(page, { timeout: 90_000 });
	await connected(page);
	assert.equal((await me(page)).dbUserId, before.dbUserId, 'a reload is the same guest');
	await place(page, 'closed');

	// ---- Where nobody new gets in --------------------------------------------------------------------
	if (!real) {
		await line(page).getByText('Nobody new can become a member here right now.', { exact: false }).waitFor();
		assert.equal(await line(page).getByRole('button').count(), 0, 'no button that leads nowhere');
	}

	// ---- Keeping it ---------------------------------------------------------------------------------
	const sent = [];
	let answers = [];
	if (!real) await context.route('**/api/auth/keep-place', async (route) => {
		sent.push({ ...route.request().postDataJSON(), signed: Boolean(route.request().headers().authorization) });
		const next = answers.shift();
		if (next === 'lost') return route.abort('connectionreset');
		if (next) return route.fulfill({ status: next.status, json: { error: next.error } });
		// The account of a member stands in for the kept one.
		const { body } = await app.api('/auth/register', { body: { username: 'Noor B', password: PASSWORD } });
		await route.fulfill({ json: body });
	});
	await place(page, 'open');
	await line(page).getByRole('button', { name: 'Keep this place' }).click();
	const window = page.getByRole('dialog', { name: 'Keep this place' });
	await window.getByText('You stay Noor, and everything you wrote stays yours.', { exact: false }).waitFor();
	await page.waitForTimeout(1000);
	await app.picture(page, '2-keep');
	await app.resize(page, { width: 390, height: 844 });
	await app.picture(page, '2-keep-phone');
	await app.resize(page, { width: 1280, height: 900 });
	const keep = window.getByRole('button', { name: 'Keep this place' });
	await window.locator('#keep-password').fill('short');
	await keep.click();
	await window.getByText('That password is too short.', { exact: false }).waitFor();
	assert.equal(sent.length, 0, 'a short password goes nowhere');
	await window.locator('#keep-password').fill(PASSWORD);
	if (!real) {
		// The rules changed while the window stood open.
		answers = [{ status: 403, error: 'New registrations temporarily require an invitation while raid mode is active' }];
		await keep.click();
		await window.getByLabel('Your invitation').fill('not a link');
		await keep.click();
		await window.getByText("This isn't an invitation from Wabi.", { exact: false }).waitFor();
		await app.picture(page, '3-keep-invited');
		answers = [{ status: 400, error: 'Invitation is invalid, expired, revoked or already used' }];
		await window.getByLabel('Your invitation').fill(`Come in: http://192.168.77.7:3000/join#invite=${SECRET}`);
		await keep.click();
		await window.getByText('This invitation is used up, ran out or was taken back.', { exact: false }).waitFor();
		// The answer gets lost, and the server had not done it.
		answers = ['lost'];
		await keep.click();
		await window.getByText("The server didn't answer.", { exact: false }).waitFor();
	}
	await page.evaluate(() => { globalThis.sameDocument = true; });
	await keep.click();
	await page.getByText('This place is yours now. You sign in as Noor.', { exact: false }).waitFor();
	await window.waitFor({ state: 'detached' });
	await line(page).waitFor({ state: 'detached' });
	await connected(page);
	await waitForState(page, async () => { let value; (await import('/src/lib/socket.ts')).currentUser.subscribe((now) => { value = now; })(); return value?.isRegistered === true; });
	assert.equal(await page.evaluate(() => globalThis.sameDocument), true, 'without loading the page again');
	if (real) assert.equal((await me(page)).dbUserId, before.dbUserId, 'the same account goes on');
	else {
		assert.ok(sent.every((one) => one.signed && one.password === PASSWORD));
		assert.deepEqual(sent.map((one) => one.inviteToken ?? null), [null, SECRET, SECRET, SECRET]);
	}
	await app.picture(page, '4-kept');
	// The other window had the same guest in it. It goes on as the member, and nobody says that a visit has ended.
	if (real) {
		await waitForState(second, async () => { let value; (await import('/src/lib/socket.ts')).currentUser.subscribe((now) => { value = now; })(); return value?.isRegistered === true; }, null, { timeout: 30_000 });
		await connected(second);
		assert.equal((await me(second)).dbUserId, before.dbUserId, 'the other window is the same account');
		assert.equal(await second.getByText('guest visit').count(), 0);
	}

	// ---- And it stays: the browser remembers the member now ------------------------------------------
	const third = watch(await context.newPage());
	await third.goto(app.address, { waitUntil: 'load' });
	await waitForAppShell(third, { timeout: 90_000 });
	await connected(third);
	assert.equal((await me(third)).isRegistered, true, 'a new tab is the member');
	assert.equal(await line(third).count(), 0);

	// ---- A member's remembered sign-in is not pushed out by a guest ------------------------------------
	const shared = await app.device();
	const member = await app.api.register('Mia');
	await app.tab(shared, member, { remember: true });
	const visitor = watch(await shared.newPage());
	await visitor.addInitScript((scope) => sessionStorage.setItem(`wabi_signed_out_here:${scope}`, '1'), encodeURIComponent(app.server.origin));
	await visitor.goto(app.address, { waitUntil: 'load' });
	await visitor.getByRole('button', { name: 'Continue as guest', exact: true }).click();
	await visitor.getByLabel('Guest display name').fill('Ben');
	await visitor.getByRole('button', { name: 'Join as guest' }).click();
	await waitForAppShell(visitor, { timeout: 90_000 });
	const remembered = await visitor.evaluate((scope) => JSON.parse(atob(localStorage.getItem(`wabi_persisted_auth_token:${scope}`).split('.')[1])).sub, encodeURIComponent(app.server.origin));
	assert.equal(Number(remembered), member.id, 'the browser still remembers the member');

	// ---- Gone for a moment, and sent away ------------------------------------------------------------
	const host = watch(await app.tab(await app.device(), owner));
	const comes = async (name) => {
		const guest = watch(await (await app.device()).newPage());
		await guest.goto(app.address, { waitUntil: 'load' });
		await guest.getByRole('button', { name: 'Continue as guest', exact: true }).click();
		await guest.getByLabel('Guest display name').fill(name);
		await guest.getByRole('button', { name: 'Join as guest' }).click();
		await waitForAppShell(guest, { timeout: 90_000 });
		await connected(guest);
		return guest;
	};
	const row = (name) => host.locator('.prow-shell').filter({ hasText: name }).locator('.prow').first();
	const suggested = () => host.locator('.mention-label').allInnerTexts();
	await host.getByText('general', { exact: true }).first().click();
	const field = host.locator('.chat-container .composer').getByRole('textbox').first();
	const leo = await comes('Leo');
	if (!(await row('Leo').isVisible())) await host.getByRole('button', { name: 'People', exact: true }).or(host.getByRole('tab', { name: 'People', exact: true })).first().click();
	await row('Leo').waitFor();
	await field.fill('@Leo');
	await host.locator('.mention-label').first().waitFor();
	assert.deepEqual(await suggested(), ['Leo'], 'somebody who is here can be called');
	await app.picture(host, '5-here');
	await leo.context().close();
	await row('Leo').waitFor({ state: 'detached' });
	await field.fill('');
	await field.fill('@Leo');
	await host.waitForTimeout(600);
	assert.deepEqual(await suggested(), [], 'a place that waits is nobody to call');
	await field.fill('');
	const picked = await host.evaluate(async () => {
		const { buildDmDirectoryUsers } = await import('/src/lib/dmUserDirectory.ts');
		const { listedMembers } = await import('/src/lib/guestMemberVisibility.ts');
		const { users, serverMembers } = await import('/src/lib/presenceIdentity.ts');
		const now = (store) => { let value; store.subscribe((next) => { value = next; })(); return value; };
		return buildDmDirectoryUsers({ onlineUsers: now(users), serverMembers: listedMembers(now(serverMembers)), currentUser: null, searchQuery: 'Leo' }).map(({ username }) => username);
	});
	assert.deepEqual(picked, [], 'nor anybody to write to');

	const pia = await comes('Pia');
	await row('Pia').waitFor();
	await row('Pia').click({ button: 'right' });
	assert.equal(await host.getByRole('menuitem', { name: 'Ban from server' }).count(), 0, 'the server bans no guests');
	await app.picture(host, '6-menu');
	await host.route('**/api/admin/guests/*/end', (route) => real ? route.fallback() : route.fulfill({ json: { success: true }, headers: { 'access-control-allow-origin': '*' } }));
	await host.getByRole('menuitem', { name: 'Send away' }).click();
	const sure = host.getByRole('alertdialog');
	await sure.getByText('no place waits for them', { exact: false }).waitFor();
	await app.picture(host, '7-send-away');
	await sure.getByRole('button', { name: 'Send away' }).click();
	await host.getByText('Pia is gone.').waitFor();
	if (real) {
		await pia.getByText('The server has ended your guest visit', { exact: false }).waitFor({ timeout: 30_000 });
		await row('Pia').waitFor({ state: 'detached' });
	} else {
		// An older server deletes a guest who reloads: then the page starts at the front door and waits for nobody.
		await pia.reload({ waitUntil: 'load' });
		await pia.getByRole('button', { name: 'Continue as guest', exact: true }).waitFor();
	}

	assert.deepEqual(errors, []);
	console.log(`PASS: a guest's place, ${real ? 'with the server' : 'with the server part played'}: the line, a reload, a new tab, keeping it, and a member who stays remembered.`);
} catch (error) {
	await app.failed();
	throw error;
} finally {
	await app.stop();
}
