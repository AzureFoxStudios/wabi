// A community with an address of its own (WABI_COMMUNITY_PATH=test), with the production build that the server
// itself serves:
// - "/" is the opening page and names no server; "/test" is the community, with its name on the tab;
// - an address, a wrong address, this very address and the last word of a place here;
// - somebody who was there before finds the place in the list, and one press leads back in;
// - an old link to a message and an invitation from before still open the community, which then shows its address;
// - the installed app starts with the community, and so does a tab that had it open at "/";
// - without a signal both open from the copy on the device.
// Needs `STATIC_BUILD=1 npm run build` before the server is built. Made-up accounts only.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { apiOf } from './signed-in-page.mjs';
import { emptyServer } from './disposable-server.mjs';
import { waitForState } from './office-state-wait.mjs';
import { waitForAppShell } from './smoke-shell.mjs';

const NAME = 'Fort Night';
const pictures = process.env.WABI_SMOKE_SCREENSHOTS;
const server = await emptyServer({
	env: { WABI_COMMUNITY_PATH: 'test' },
	files: { 'admin_policies.json': JSON.stringify({ frontend_app_metadata: { displayName: NAME, accentColor: '#c2552d' } }) }
});
const { port } = new URL(server.origin), api = apiOf(server.origin);
// On 127.0.0.1 the app keeps no offline copy, so it gets a made-up name that the browser treats as secure.
const host = 'wabi.example.org', origin = `http://${host}`, place = `${origin}/test`;
// An invitation needs https or an address at home, so the invited come by this one.
const home = '192.168.77.7';
// Nothing here may leave this machine, so a proxy for the outside world is not handed on.
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/proxy/i.test(name)));
// The whole browser, not the slim one Playwright takes by itself: only this one keeps a service worker here.
const own = process.env.WABI_SMOKE_CHROMIUM_PATH;
const browser = await chromium.launch({ env, ...(own ? { executablePath: own } : { channel: 'chromium' }), args: ['--no-proxy-server', `--host-resolver-rules=MAP ${host} 127.0.0.1:${port}, MAP ${home} 127.0.0.1:${port}`, `--unsafely-treat-insecure-origin-as-secure=${origin}`] });
const WIDE = { width: 1280, height: 900 }, PHONE = { width: 390, height: 844 };
const broken = [];

async function device({ viewport = WIDE } = {}) {
	const context = await browser.newContext({ viewport, locale: 'en-US' });
	const page = await context.newPage();
	page.setDefaultTimeout(30_000);
	page.on('pageerror', (error) => broken.push(error.message));
	return { context, page };
}
const picture = async (page, name) => { if (pictures) await page.screenshot({ path: join(pictures, `${name}.png`) }); };
const heading = (page) => page.getByRole('heading', { name: 'Where to?', exact: true });
const signIn = (page) => page.locator('.login-auth-panel input[autocomplete="username"]');
const atPlace = (page) => page.waitForURL((url) => url.pathname === '/test');
const type = async (page, words) => { await page.getByLabel('Address or invitation link').fill(words); await page.getByRole('button', { name: 'Go', exact: true }).click(); };

try {
	const owner = await api.register('made_up_owner');
	const member = await api.register('made_up_member');
	for (const { token } of [owner, member]) await api('/server-center/reception/complete', { token });
	const rooms = (await api('/channels', { token: member.token, method: 'GET' })).body;
	const room = (rooms.channels ?? rooms).find((channel) => channel.name === 'general')?.id;
	assert.ok(room, 'a room for the old link');

	// ---- somebody who has never been here
	for (const viewport of [WIDE, PHONE]) {
		const { context, page } = await device({ viewport });
		await page.goto(origin);
		await heading(page).waitFor();
		await page.locator('#wabi-boot-shell').waitFor({ state: 'detached' });
		assert.equal(await page.title(), 'Wabi');
		assert.ok(!(await page.evaluate(() => document.body.innerText)).includes(NAME), 'the opening page names no server');
		assert.equal(await page.locator('.places').count(), 0);
		assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth && document.querySelector('.public-page').scrollWidth <= innerWidth), 'fits the window');
		for (const control of await page.locator('.public-page :is(a:not(.public-skip), button, input, select)').all()) {
			const { height } = await control.boundingBox();
			assert.ok(height >= 43.5, `big enough for a finger: ${height} px, ${await control.evaluate((node) => node.outerHTML.slice(0, 120))}`);
		}
		assert.ok((await page.locator('.public-header').boundingBox()).height < 80, 'one line at the top');
		await picture(page, `opening-${viewport === PHONE ? 'phone' : 'wide'}`);
		await context.close();
	}
	{
		const { context, page } = await device();
		await page.goto(`${origin}/opening`);
		await page.locator('.public-status').filter({ hasText: /^404$/ }).waitFor();
		await page.goto(origin);
		await type(page, 'friends');
		await page.getByRole('alert').filter({ hasText: "That's no address" }).waitFor();
		await type(page, origin);
		await page.getByRole('alert').filter({ hasText: "That's this page" }).waitFor();
		await picture(page, 'opening-here');
		assert.equal(new URL(page.url()).pathname, '/');
		const remembered = 'https://other-community.invalid';
		await page.evaluate((server) => {
			localStorage.setItem('wabi.serverUrl', server);
			localStorage.setItem('wabi.serverUrlRemember', 'true');
		}, remembered);
		await type(page, 'test');
		await atPlace(page);
		await signIn(page).waitFor();
		assert.equal(await page.evaluate(() => sessionStorage.getItem('wabi.serverUrlOfTab')), origin);
		assert.equal(await page.evaluate(() => localStorage.getItem('wabi.serverUrl')), remembered);
		await waitForState(page, (name) => document.title.includes(name), NAME);
		// Loading it again stays there, and the way back leads to the opening page.
		await page.reload();
		await signIn(page).waitFor();
		assert.equal(page.url(), place);
		await page.goBack();
		await heading(page).waitFor();
		await context.close();
	}

	// ---- a friend with an invitation, opened directly or typed on the opening page: it leads into the community
	for (const typed of [false, true]) {
		const { body } = await api('/invites', { token: owner.token, body: { expiresInHours: 1 } });
		const link = `http://${home}/join#invite=${body.token}`;
		const { context, page } = await device({ viewport: PHONE });
		await page.goto(typed ? `http://${home}` : link);
		if (typed) await type(page, link);
		await page.locator('#new-name').fill(typed ? 'Mia' : 'Noa');
		await page.locator('#new-password').fill('Made-up-words-2027!');
		await page.getByRole('button', { name: 'Join', exact: true }).click();
		await page.locator('.composer__input').waitFor({ timeout: 60_000 });
		assert.equal(page.url(), `http://${home}/test`);
		await context.close();
	}

	// ---- somebody who is signed in
	const { context, page } = await device();
	await context.addInitScript(({ person, scope }) => {
		if (localStorage.getItem('fixture-seeded')) return;
		localStorage.setItem('fixture-seeded', '1');
		localStorage.setItem(`wabi_persisted_auth_token:${scope}`, person.token);
		localStorage.setItem(`wabi_persisted_refresh_token:${scope}`, person.refresh);
		localStorage.setItem(`wabi_username:${scope}`, person.name);
		localStorage.setItem(`wabi_db_user_id:${scope}`, String(person.id));
		localStorage.setItem('wabi_has_logged_in', 'true');
	}, { person: member, scope: encodeURIComponent(origin) });
	await page.goto(place);
	await waitForAppShell(page);
	assert.equal(page.url(), place);
	assert.ok((await page.title()).includes(NAME), await page.title());

	await page.goto(origin);
	await heading(page).waitFor();
	const known = page.locator('.places a');
	await known.filter({ hasText: NAME }).waitFor();
	assert.equal(await known.count(), 1);
	assert.equal(await known.getAttribute('href'), place, 'a new tab opens the community, too');
	assert.ok((await known.innerText()).includes(`${host}/test`));
	await page.locator('#wabi-boot-shell').waitFor({ state: 'detached' });
	await picture(page, 'opening-known');
	// It was the opening page, and stays it. Its start screen names nobody, either.
	await page.addInitScript(() => {
		const watch = () => { const title = document.getElementById('wabi-boot-title'); if (title && location.pathname === '/') (window.startSaid ??= new Set()).add(title.textContent); requestAnimationFrame(watch); };
		requestAnimationFrame(watch);
	});
	await page.reload();
	await heading(page).waitFor();
	await page.locator('#wabi-boot-shell').waitFor({ state: 'detached' });
	assert.deepEqual(await page.evaluate(() => [...(window.startSaid ?? [])]), ['Wabi']);
	// A notification that was pressed comes to this tab when it was used last.
	await page.evaluate((channelId) => navigator.serviceWorker.dispatchEvent(new MessageEvent('message', { data: { type: 'wabi-navigate', payload: { kind: 'channel', channelId } } })), room);
	await atPlace(page);
	await waitForAppShell(page);
	await page.goto(origin);
	await known.click();
	await atPlace(page);
	await waitForAppShell(page);

	// An old link to a message, and one that a notification opens.
	await page.goto(origin);
	await heading(page).waitFor();
	await type(page, `${origin}/#channel/${encodeURIComponent(room)}/message/gone`);
	await atPlace(page);
	await waitForAppShell(page);
	await page.goto(`${origin}/#channel/${encodeURIComponent(room)}/message/gone`);
	await waitForAppShell(page);
	await atPlace(page);
	await page.goto(`${origin}/?wabiNav=channel&channelId=${encodeURIComponent(room)}`);
	await waitForAppShell(page);
	await page.waitForURL(place);
	await page.goto(`${origin}/c/${encodeURIComponent(room)}?ref=forum_post:none`);
	await waitForAppShell(page);
	await atPlace(page);

	// The installed app starts at "/". An iPhone says so with this word.
	const installed = await context.newPage();
	await installed.addInitScript(() => Object.defineProperty(navigator, 'standalone', { value: true }));
	await installed.goto(origin);
	await waitForAppShell(installed);
	await installed.waitForURL(place);
	await installed.close();

	// A tab from before: the community was open at "/", and the person loads it again.
	const old = await context.newPage();
	await old.goto(`${origin}/?from=before`);
	await waitForAppShell(old);
	await old.evaluate(() => { sessionStorage.removeItem('wabi.opening'); history.replaceState(history.state, '', '/'); });
	await old.reload();
	await waitForAppShell(old);
	await old.waitForURL(place);
	await old.close();

	// ---- no signal: both open from the device
	await page.goto(place);
	await waitForAppShell(page);
	await waitForState(page, async () => {
		const list = await fetch('/precache-manifest.json').then((response) => response.json());
		const name = (await caches.keys()).find((key) => key.startsWith('app-assets-'));
		const shell = (await caches.keys()).find((key) => key.startsWith('shell-cache-'));
		return Boolean(navigator.serviceWorker.controller && name && (await (await caches.open(name)).keys()).length === list.assets.length && shell && await (await caches.open(shell)).match('/'));
	}, null, { timeout: 120_000, interval: 500 });
	await page.waitForTimeout(2500); // the page has told the worker that it runs
	await context.setOffline(true);
	await page.goto(origin);
	await heading(page).waitFor();
	assert.equal(await page.title(), 'Wabi');
	await page.waitForTimeout(2500);
	await page.goto(place);
	await page.locator('.main-content, .login-auth-panel, .app-loading').first().waitFor();
	assert.equal(await heading(page).count(), 0);
	assert.ok((await page.title()).includes(NAME), 'the copy on the device knows the name');
	await picture(page, 'place-without-signal');
	await context.close();

	assert.deepEqual(broken, []);
	console.log('The opening page and the community at its own address: ok');
} catch (error) {
	if (pictures) await Promise.all(browser.contexts().flatMap((context) => context.pages()).map((page, index) => page.screenshot({ path: join(pictures, `failed-${index}.png`) }).catch(() => undefined)));
	throw error;
} finally {
	await browser.close();
	await server.stop();
}
