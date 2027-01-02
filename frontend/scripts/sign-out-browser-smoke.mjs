// Signing out in the web app ends that sign-in on the server, with its other tabs, and nothing else:
// other devices, other people in the same browser and other saved servers stay signed in. When the
// server cannot be reached the screen signs out all the same and says what is still signed in.
// WABI_SMOKE_SCREENSHOTS names a folder for pictures.
import assert from 'node:assert/strict';
import { emptyServer } from './disposable-server.mjs';
import { chromium } from 'playwright';
import { apiOf, startApp, windowsOfTheirOwnPage } from './signed-in-page.mjs';
import { openSettings } from './smoke-shell.mjs';

const app = await startApp(chromium);
const { api } = app;
const other = await emptyServer();
const loginPage = (page) => page.locator('.login-container');
const warning = (page) => page.locator('.login-notice');
/** A page that loads again needs over ten seconds under Vite on a busy machine. Only those waits are long. */
const SLOW_PAGE = 60_000;

async function signOut(page) {
	const settings = await openSettings(page, 'Notifications');
	await settings.locator('.settings-signout').click();
	await page.getByRole('alertdialog').getByRole('button', { name: 'Sign out' }).click();
}
/** The steps share the server and the browser, and nothing else: they run three at a time. */
const steps = [];
const step = (name, run) => steps.push([name, run]);

try {
	const owner = await api.register('owner_fixture');
	assert.equal((await api('/admin/policies/auth_policy', { token: owner.token, body: { mode: 'open', allowGuest: true, allowRegister: true, emailVerifyRequired: false } })).status, 200);
	await api.register('member_fixture');
	await api.register('second_fixture');

	step('two tabs of one sign-in, and another device', async () => {
		const here = await api.signIn('member_fixture'), phone = await api.signIn('member_fixture');
		const context = await app.device(), elsewhere = await app.device();
		const one = await app.tab(context, here, { remember: true });
		const two = await app.tab(context, here, { remember: true });
		const far = await app.tab(elsewhere, phone);
		const sent = [];
		context.on('request', (request) => { if (request.method() === 'POST' && request.url().endsWith('/api/auth/logout')) sent.push([request.url(), request.headers().authorization]); });
		// The page does not wait for the server (the slow server below checks that), so this check does.
		const told = context.waitForEvent('response', { predicate: (response) => response.request().method() === 'POST' && response.url().endsWith('/api/auth/logout'), timeout: 15_000 });
		await signOut(one);
		await loginPage(one).waitFor();
		await loginPage(two).waitFor();
		assert.equal((await told).status(), 200);
		assert.equal(sent.length, 1, 'one request ends the sign-in');
		assert.equal(sent[0][0], `${app.server.origin}/api/auth/logout`);
		assert.equal(await api.signedIn(here), false, 'the server still accepts the signed-out sign-in');
		assert.equal(await api.canRenew(here), false, 'the signed-out sign-in can still be renewed');
		await one.waitForTimeout(500);
		assert.equal(await warning(one).count(), 0, 'a confirmed sign-out warns about nothing');
		await app.picture(two, 'other-tab');
		assert.equal(await api.signedIn(phone), true, 'another device was signed out');
		assert.equal(await loginPage(far).count(), 0);
		await one.reload();
		await loginPage(one).waitFor({ timeout: SLOW_PAGE });
		await context.close(); await elsewhere.close();
	});

	step('the server cannot be reached', async () => {
		const here = await api.signIn('member_fixture');
		const context = await app.device();
		const one = await app.tab(context, here, { remember: true });
		const two = await app.tab(context, here, { remember: true });
		await context.route('**/api/auth/logout', (route) => route.abort('internetdisconnected'));
		await signOut(one);
		await loginPage(one).waitFor({ timeout: 2000 });
		await warning(one).getByText('The server did not confirm it').waitFor();
		assert.equal(await api.signedIn(here), true, 'fixture: the sign-in must still be alive here');
		// This browser forgets the sign-in in all its tabs, whatever the server says.
		await loginPage(two).waitFor();
		await warning(two).getByText('You signed out in another tab.').waitFor();
		await context.close();
	});

	step('the server answers slowly, or with an error', async () => {
		const here = await api.signIn('member_fixture');
		const context = await app.device();
		const page = await app.tab(context, here, { remember: true });
		await context.route('**/api/auth/logout', async (route) => { await new Promise((resolve) => setTimeout(resolve, 2500)); await route.continue(); });
		const started = Date.now();
		await signOut(page);
		await loginPage(page).waitFor();
		assert.ok(await api.signedIn(here), 'the screen waited for the server');
		assert.equal(await warning(page).count(), 0);
		console.log(`  the sign-in page shows after ${Date.now() - started} ms`);
		await page.waitForTimeout(3500);
		assert.equal(await api.signedIn(here), false);
		assert.equal(await warning(page).count(), 0);
		await context.close();

		const again = await app.device();
		const failing = await app.tab(again, await api.signIn('member_fixture'));
		await again.route('**/api/auth/logout', (route) => route.fulfill({ status: 503, json: {} }));
		// The keyboard shortcut signs out as well.
		await failing.keyboard.press('Control+Shift+O');
		await warning(failing).waitFor();
		const languages = await app.languages(failing), said = new Set();
		for (const [width, height] of [[1280, 900], [390, 844], [320, 740]]) {
			await failing.setViewportSize({ width, height });
			for (const language of languages) {
				await failing.evaluate(async (code) => (await import('/src/lib/i18n/index.ts')).setAppLocale(code), language);
				await failing.waitForTimeout(150);
				said.add(await warning(failing).innerText());
				assert.equal(await failing.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth <= 1), true, `too wide at ${width}px in ${language}`);
				await app.picture(failing, `signed-out-${width}-${language}`);
			}
		}
		assert.equal(said.size, languages.length, 'the warning follows the language');
		await again.close();
	});

	step('the tab is closed right after signing out', async () => {
		const here = await api.signIn('member_fixture');
		const context = await app.device();
		const page = await app.tab(context, here);
		const stays = await context.newPage(); // the browser itself stays open
		await page.keyboard.press('Control+Shift+O');
		await page.close({ runBeforeUnload: true });
		for (let tries = 0; tries < 40 && await api.signedIn(here); tries++) await stays.waitForTimeout(100);
		assert.equal(await api.signedIn(here), false, 'closing the tab kept the sign-in alive');
		await context.close();
	});

	step('two people in one browser', async () => {
		const a = await api.signIn('member_fixture'), b = await api.signIn('second_fixture');
		const context = await app.device();
		const mine = await app.tab(context, a);
		const theirs = await app.tab(context, b);
		await signOut(mine);
		await loginPage(mine).waitFor();
		await mine.waitForTimeout(1000);
		assert.equal(await api.signedIn(a), false);
		assert.equal(await api.signedIn(b), true, 'somebody else was signed out');
		assert.equal(await loginPage(theirs).count(), 0);
		await theirs.reload();
		await theirs.waitForTimeout(1500);
		assert.equal(await loginPage(theirs).count(), 0, 'the other person lost their sign-in in this browser');
		await context.close();
	});

	step('two people in one browser, one of them remembered', async () => {
		const anna = await api.signIn('member_fixture'), bert = await api.signIn('second_fixture');
		const context = await app.device();
		const annaTab = await app.tab(context, anna, { remember: true });
		const bertTab = await app.tab(context, bert);
		// A renewal, as the app does it every 15 minutes, must bring back the same person.
		const renewed = await bertTab.evaluate(async () => {
			await (await import('/src/lib/api/authRefresh.ts')).tryRefresh();
			return JSON.parse(atob((await import('/src/lib/authSession.ts')).getAuthToken().split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).sub;
		});
		assert.equal(renewed, String(bert.id), 'Bert’s tab became Anna');
		await signOut(bertTab);
		await loginPage(bertTab).waitFor();
		await bertTab.waitForTimeout(1000);
		assert.equal(await api.canRenew(bert), false);
		assert.equal(await api.signedIn(anna), true, 'Bert’s sign-out ended Anna’s sign-in');
		assert.equal(await loginPage(annaTab).count(), 0);
		await bertTab.reload();
		await loginPage(bertTab).waitFor({ timeout: SLOW_PAGE });
		// Somebody joins as a guest where Bert signed out: that is no sign-out of Anna.
		await bertTab.locator('.login-container').getByRole('button', { name: 'Continue as guest' }).click();
		await bertTab.locator('.login-container input:visible').last().fill('visiting_guest');
		await bertTab.keyboard.press('Enter');
		await loginPage(bertTab).waitFor({ state: 'detached' });
		await annaTab.waitForTimeout(500);
		assert.equal(await loginPage(annaTab).count(), 0, 'a guest joining threw Anna out');
		// Anna closes her tab; the browser still remembers her.
		await annaTab.close();
		const again = await context.newPage();
		await again.goto(app.address);
		await again.locator('.main-content .chat-surface').waitFor({ timeout: 60_000 });
		assert.equal(await api.signedIn(anna), true);
		await context.close();
	});

	/** A channel in a window of its own, opened by the app as a person does it. */
	const channelWindow = async (page, person) => {
		const channel = (await api('/channels', { token: person.token, method: 'GET' })).body.channels.find((one) => one.channel_type === 'text' || one.type === 'text' || one.kind === 'text');
		const [popup] = await Promise.all([
			page.waitForEvent('popup'),
			page.evaluate(async (id) => (await import('/src/lib/detachedPanels.ts')).openChannelWindow({ id, name: 'not its name' }), channel.id)
		]);
		popup.setDefaultTimeout(60_000);
		await composer(popup).first().waitFor();
		return { popup, channel };
	};
	const composer = (popup) => popup.locator('textarea:visible, [contenteditable=true]:visible');
	/** Nothing of the chat may stay on this screen, and it says why. */
	const stopped = async (popup) => {
		await popup.getByRole('alert').getByText('You are signed out').waitFor({ timeout: SLOW_PAGE });
		assert.equal(await composer(popup).count(), 0, 'the chat is still on the screen');
	};

	for (const remember of [true, false]) step(`a chat in a window of its own, ${remember ? 'with a remembered sign-in' : 'with the one the main window lends'}`, async () => {
		const here = await api.signIn('member_fixture'), somebody = await api.signIn('second_fixture');
		const context = await app.device();
		await windowsOfTheirOwnPage(context);
		const page = await app.tab(context, here, { remember });
		const { popup, channel } = await channelWindow(page, here);
		await popup.getByRole('heading', { name: `#${channel.name}`, exact: true }).waitFor();
		assert.equal(await popup.getByText('not its name').count(), 0, 'the name comes from the server');
		assert.equal(await popup.evaluate(() => Object.keys(sessionStorage).some((key) => key.startsWith('wabi_refresh_token:') && !localStorage.getItem(key.replace('wabi_refresh_token:', 'wabi_persisted_refresh_token:')))), false, 'a borrowing window keeps nothing to renew with');
		// Somebody else in this browser signs out: that is not this window's sign-in.
		const theirs = await app.tab(context, somebody);
		await signOut(theirs);
		await loginPage(theirs).waitFor();
		await popup.waitForTimeout(500);
		assert.ok(await composer(popup).count(), 'another person’s sign-out closed this window');
		await page.keyboard.press('Control+Shift+O');
		await stopped(popup);
		await app.picture(popup, `window-signed-out-${remember ? 'remembered' : 'lent'}`);
		await context.close();
	});

	step('a window left open while the main one changes accounts', async () => {
		const first = await api.signIn('member_fixture'), second = await api.signIn('second_fixture');
		const context = await app.device();
		await windowsOfTheirOwnPage(context);
		const page = await app.tab(context, first);
		const { popup } = await channelWindow(page, first);
		// The sign-in changed where no panels are, so nobody told the window.
		await page.evaluate((person) => {
			const scope = encodeURIComponent(person.origin);
			sessionStorage.setItem(`wabi_auth_token:${scope}`, person.token);
			sessionStorage.setItem(`wabi_refresh_token:${scope}`, person.refresh);
			localStorage.setItem(`wabi_username:${scope}`, person.name);
			localStorage.setItem(`wabi_db_user_id:${scope}`, String(person.id));
		}, second);
		await page.reload();
		await page.locator('.main-content .chat-surface').waitFor({ timeout: 60_000 });
		assert.equal(await popup.evaluate(async () => (await import('/src/lib/api/authRefresh.ts')).tryRefresh()), false, 'it took the other account’s token');
		await stopped(popup);
		assert.equal(await popup.evaluate((origin) => sessionStorage.getItem(`wabi_auth_token:${encodeURIComponent(origin)}`), second.origin), null);
		assert.equal(await api.signedIn(second), true, 'the main window’s sign-in is untouched');
		// The stopped window is still there. It stands in for nothing: the chat opens in a new one,
		// also after the main window asked again who is out there.
		await page.reload();
		await page.locator('.main-content .chat-surface').waitFor({ timeout: 60_000 });
		const again = await channelWindow(page, second);
		assert.notEqual(again.popup, popup);
		await stopped(popup);
		await context.close();
	});

	step('two saved servers', async () => {
		const elsewhere = apiOf(other.origin);
		const there = await elsewhere.register('member_fixture');
		const here = await api.signIn('member_fixture');
		const context = await app.device();
		await context.addInitScript(({ there }) => {
			const scope = encodeURIComponent(there.origin);
			localStorage.setItem(`wabi_persisted_auth_token:${scope}`, there.token);
			localStorage.setItem(`wabi_persisted_refresh_token:${scope}`, there.refresh);
		}, { there });
		const page = await app.tab(context, here, { remember: true });
		const reached = [];
		context.on('request', (request) => { if (request.url().startsWith(other.origin)) reached.push(request.url()); });
		await signOut(page);
		await loginPage(page).waitFor();
		await page.waitForTimeout(500);
		assert.equal(await api.signedIn(here), false);
		assert.deepEqual(reached.filter((url) => url.includes('/auth/')), [], 'the other server was contacted');
		assert.equal(await elsewhere.signedIn(there), true, 'the sign-in on the other server ended');
		assert.equal(await page.evaluate((origin) => localStorage.getItem(`wabi_persisted_auth_token:${encodeURIComponent(origin)}`), other.origin), there.token);
		await context.close();
	});

	for (const reachable of [true, false]) step(`a guest, server ${reachable ? 'reachable' : 'not reachable'}`, async () => {
		const { status, body } = await api('/auth/guest', { body: { username: `guest_${reachable}` } });
		assert.equal(status, 200);
		const guest = { id: body.user.id, name: body.user.username, token: body.accessToken, refresh: body.refreshToken, origin: app.server.origin };
		const context = await app.device();
		const page = await app.tab(context, guest, { guest: true });
		if (!reachable) await context.route('**/api/auth/logout', (route) => route.abort());
		await page.keyboard.press('Control+Shift+O');
		await loginPage(page).waitFor();
		await page.waitForTimeout(800);
		if (reachable) assert.equal(await warning(page).count(), 0);
		else {
			const text = await warning(page).innerText();
			assert.match(text, /guest visit/);
			assert.doesNotMatch(text, /password/, 'a guest has no password');
		}
		await context.close();
	});
	await Promise.all([0, 1, 2].map(async () => {
		for (let next = steps.shift(); next; next = steps.shift()) {
			await next[1]();
			console.log(`- ${next[0]}`);
		}
	}));
	console.log('sign-out browser smoke passed');
} catch (error) {
	await app.failed();
	throw error;
} finally {
	await app.stop();
	await other.stop();
}
