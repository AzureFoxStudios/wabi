// GOOD TEST. Caught: after one lost script file the sign-in page never finished and the app did
//   not open. Fixed in 6f653396e.
// The first visit with the production build that the server itself serves (the other checks use the
// development server, which loads everything by itself and hides mistakes in how a build is cut up):
// what the sign-in page asks for, its words in every language, the start without a connection, a
// second visit, a file that is dropped on the way, and a page that is still open after an update.
// Needs `STATIC_BUILD=1 npm run build` before the server is built. Made-up accounts only.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chromium } from 'playwright';
import { emptyServer } from './disposable-server.mjs';
import { waitForState } from './office-state-wait.mjs';

const words = JSON.parse(readFileSync(new URL('../src/lib/i18n/locales/en.json', import.meta.url), 'utf8'));
const PASSWORD = 'Local-fixture-only-3200!';
const server = await emptyServer();
const { port } = new URL(server.origin);
// On 127.0.0.1 the app keeps no offline copy, so it gets a made-up name that the browser treats as secure.
const origin = `http://wabi.test:${port}`;
// Nothing here may leave this machine, so a proxy for the outside world is not handed on.
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/proxy/i.test(name)));
const browser = await chromium.launch({ env, executablePath: process.env.WABI_SMOKE_CHROMIUM_PATH || undefined, args: ['--no-proxy-server', '--host-resolver-rules=MAP wabi.test 127.0.0.1', `--unsafely-treat-insecure-origin-as-secure=${origin}`] });
const WIDE = { width: 1280, height: 900 }, PHONE = { width: 390, height: 844 };
const SIGN_IN = '.login-auth-panel input[autocomplete="username"]', WRITE = '.composer__input';
const built = (url) => new URL(url).pathname.startsWith('/_app/immutable/');
/** A text key that reached the screen, like "settings.sections.display_name". */
const rawKeys = async (page) => {
	const named = await page.evaluate(() => document.body.innerText.match(/\b[a-z][a-z0-9_]*(?:\.[A-Za-z0-9_-]+)+/g) ?? []);
	const inFile = (word) => word.split('.').reduce((node, part) => node?.[part], words) !== undefined;
	return named.filter((word) => inFile(word) || (/^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$/.test(word) && !/^(?:wabi\.test|e\.g|i\.e)$/.test(word)));
};

async function visitor(viewport, { language } = {}) {
	const context = await browser.newContext({ viewport });
	if (language) await context.addInitScript((code) => { if (!localStorage.getItem('wabi_locale')) localStorage.setItem('wabi_locale', code); }, language);
	const page = await context.newPage(), asked = [], broken = [];
	page.setDefaultTimeout(30_000);
	page.on('request', (request) => { if (built(request.url())) asked.push(new URL(request.url()).pathname); });
	page.on('pageerror', (error) => broken.push(error.message));
	return { context, page, asked, broken };
}
const offlineCopyReady = (page) => waitForState(page, async () => {
	const list = await fetch('/precache-manifest.json').then((response) => response.json());
	const name = (await caches.keys()).find((key) => key.startsWith('app-assets-'));
	return Boolean(navigator.serviceWorker.controller && name && (await (await caches.open(name)).keys()).length === list.assets.length);
}, null, { timeout: 90_000, interval: 250 });

try {
	const register = async (username) => {
		const response = await fetch(`${server.origin}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username, password: PASSWORD }) });
		assert.equal(response.status, 200, `register ${username}`);
		return (await response.json()).accessToken;
	};
	await register('made_up_owner');
	const token = await register('made_up_member');
	await fetch(`${server.origin}/api/server-center/reception/complete`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
	const html = await (await fetch(server.origin)).text(), list = JSON.parse(/const files = (\{.*\});/.exec(html)?.[1] ?? 'null');
	assert.ok(list?.door.length && list.app.length, 'the page names the files of a visit; the server needs a static build');

	// How the server sends build files.
	const [file] = list.app, plain = await fetch(server.origin + file, { headers: { 'Accept-Encoding': 'identity', Origin: 'http://elsewhere.example' } });
	assert.equal(plain.headers.get('content-encoding'), null);
	const small = await fetch(server.origin + file, { headers: { 'Accept-Encoding': 'br' } });
	assert.equal(small.headers.get('content-encoding'), 'br');
	assert.equal(await small.text(), await plain.text(), 'both forms are the same file');
	assert.equal(small.headers.get('vary'), 'accept-encoding', 'a copy is good for every request of the app');
	assert.equal((await fetch(`${server.origin}${file}.br`)).status, 404, 'the compressed form has no address of its own');

	// The sign-in page: few files, none of the app, and real words in every language.
	for (const viewport of [WIDE, PHONE]) for (const language of ['en', 'es', 'th']) {
		const { context, page, asked, broken } = await visitor(viewport, { language });
		await page.goto(origin);
		await page.locator(SIGN_IN).waitFor();
		await waitForState(page, (code) => document.documentElement.lang === code, language);
		// Whoever types a name and a password stays a while: nothing of the app may come in meanwhile, either.
		if (viewport === WIDE && language === 'en') await page.waitForTimeout(4000);
		const until = new Set(asked);
		assert.ok(until.size <= 45, `${until.size} build files before one can sign in (${language})`);
		assert.deepEqual([...until].filter((path) => list.app.includes(path)), [], 'the app is not loaded before anybody signs in');
		assert.deepEqual(await rawKeys(page), [], `sign-in page, ${language}`);
		await page.locator('.login-auth-panel [role="tab"], .login-auth-panel button').filter({ hasText: /create|crear|สร้าง|regist|สมัคร/i }).first().click();
		await page.locator('.login-auth-panel input[autocomplete="new-password"]').first().waitFor();
		assert.deepEqual(await rawKeys(page), [], `registration, ${language}`);
		assert.deepEqual(broken, []);
		await context.close();
	}

	// Signing in: typing starts the download, the field keeps what is typed, no text key shows.
	for (const [viewport, language] of [[WIDE, 'en'], [PHONE, 'th'], [WIDE, 'es']]) {
		const { context, page, asked, broken } = await visitor(viewport, { language });
		await page.goto(origin);
		await page.locator(SIGN_IN).fill('made_up_member');
		for (let wait = 0; !list.app.every((path) => asked.includes(path)); wait++) { assert.ok(wait < 300, 'typing starts the download'); await page.waitForTimeout(100); }
		await page.locator('.login-auth-panel input[type="password"]').fill(PASSWORD);
		await page.keyboard.press('Enter');
		await page.locator(WRITE).waitFor();
		await page.locator(WRITE).fill('typed at once');
		await page.waitForTimeout(1500);
		assert.equal(await page.locator(WRITE).inputValue(), 'typed at once');
		assert.deepEqual(await rawKeys(page), [], `after signing in, ${language}`);
		assert.ok(list.app.every((path) => asked.filter((one) => one === path).length <= 2), 'no file of the app is loaded again');

		if (language === 'en') {
			// Later visits use the offline copy for every build file, also without a connection.
			await offlineCopyReady(page);
			const cdp = await context.newCDPSession(page), fromServer = [];
			await cdp.send('Network.enable');
			cdp.on('Network.responseReceived', ({ response }) => { if (built(response.url) && !response.fromServiceWorker && !response.fromDiskCache) fromServer.push(response.url); });
			await page.reload();
			await page.locator(WRITE).waitFor();
			assert.deepEqual(fromServer, [], 'a later visit asks the server for no build file');
			await context.setOffline(true);
			await page.reload();
			await page.locator('.layout-root').waitFor();
			assert.deepEqual(await rawKeys(page), [], 'without a connection');
			await context.setOffline(false);
		}
		assert.deepEqual(broken, [], language);
		await context.close();
	}

	{ // Without a connection, never signed in: the sign-in page is there.
		const { context, page } = await visitor(PHONE);
		await page.goto(origin);
		await offlineCopyReady(page);
		await context.setOffline(true);
		await page.reload();
		await page.locator('.login-auth-panel').waitFor();
		await context.close();
	}

	{ // A file of the app gets lost on the way: said, and the next try works.
		const { context, page } = await visitor(WIDE);
		await context.addInitScript(() => { Object.defineProperty(navigator, 'serviceWorker', { value: undefined }); delete Navigator.prototype.serviceWorker; });
		let lose = true;
		await page.route((url) => list.app.includes(url.pathname) && url.pathname.endsWith('.js'), (route) => lose ? route.abort('connectionreset') : route.continue());
		await page.goto(origin);
		await page.locator(SIGN_IN).fill('made_up_member');
		await page.locator('.login-auth-panel input[type="password"]').fill(PASSWORD);
		await page.keyboard.press('Enter');
		// One lost file is asked for again by itself.
		await page.waitForTimeout(500);
		lose = false;
		await page.locator(WRITE).waitFor();
		// When it stays away, the page says so for as long as that lasts, and opens by itself once the line is back.
		lose = true;
		await page.reload();
		const notice = page.locator('.app-loading').getByText(words.app_page.bundle_failed);
		await notice.waitFor();
		await page.waitForTimeout(6000);
		assert.ok(await notice.isVisible(), 'the page still says why it does not open');
		lose = false;
		await page.locator(WRITE).waitFor();
		await context.close();
	}

	{ // A stylesheet or the text gets lost once: the screen waits for it and never opens bare or in text keys.
		const losing = async (lost, address, justJoined = false) => {
			const { context, page } = await visitor(WIDE);
			await context.addInitScript(() => { delete Navigator.prototype.serviceWorker; });
			if (justJoined) await context.addInitScript(() => sessionStorage.setItem('wabi.join.joined', '1'));
			const left = new Set(lost);
			await page.route((url) => left.has(url.pathname), (route) => left.delete(new URL(route.request().url()).pathname) ? route.abort('connectionreset') : route.continue());
			await page.goto(origin + address);
			return { context, page, left };
		};
		const styles = list.app.filter((path) => path.endsWith('.css'));
		const { context, page, left } = await losing(styles, '/');
		await page.locator(SIGN_IN).fill('made_up_member');
		await page.locator('.login-auth-panel input[type="password"]').fill(PASSWORD);
		await page.keyboard.press('Enter');
		await page.locator(WRITE).waitFor();
		assert.equal(left.size, 0, 'the styles were lost');
		assert.deepEqual(await page.evaluate((styles) => styles.filter((path) => ![...document.styleSheets].some((sheet) => sheet.href?.endsWith(path))), styles), []);
		await context.close();
		const privacy = await losing([...list.languages.en.app, ...list.languages.en.later], '/privacy');
		await privacy.page.locator('h1').first().waitFor();
		assert.equal(privacy.left.size, 0, 'the text was lost');
		assert.deepEqual(await rawKeys(privacy.page), [], '/privacy after a lost file');
		await privacy.context.close();
		// A file of the start itself. No browser asks for a lost script again by itself: the start screen stayed, or an
		// error page came, and the button did nothing. So the page fetches the file and starts over.
		const own = list.door.filter((path) => /\/(?:nodes|assets)\/(?:\d+|shell|door)\.[^/]+\.js$|\/(?:shell|door)\.[^/]+\.js$/.test(path));
		assert.ok(own.length > 3, own.join());
		for (const path of [/\/_app\/immutable\/entry\/start\.[\w-]+\.js/.exec(html)[0], ...own]) {
			const start = await losing([path], '/');
			await start.page.locator(SIGN_IN).waitFor();
			assert.equal(start.left.size, 0, `${path} was lost`);
			await start.context.close();
		}
		const joined = await losing([own[0]], '/', true); // right after joining, with the words for that
		await joined.page.locator(SIGN_IN).waitFor();
		assert.equal(joined.left.size, 0, 'lost after joining');
		await joined.context.close();
	}

	{ // One that stays away although the server answers: three more starts, then the page stands still, says why, and its button works.
		const { context, page } = await visitor(PHONE);
		await context.addInitScript(() => { delete Navigator.prototype.serviceWorker; });
		const signIn = list.door.find((path) => path.includes('/nodes/') && !list.opening.includes(path));
		let gone = true, starts = 0;
		page.on('domcontentloaded', () => starts++);
		await page.route((url) => url.pathname === signIn, (route) => gone ? route.fulfill({ status: 404, body: 'Not found' }) : route.continue());
		await page.goto(origin);
		const why = page.getByText('Part of this page got lost on the way.', { exact: true });
		for (let wait = 0; !(starts === 4 && await why.isVisible().catch(() => false)); wait++) { assert.ok(wait < 600, `it says why (${starts} starts)`); await page.waitForTimeout(100); }
		await page.waitForTimeout(3000);
		assert.equal(starts, 4, 'the page does not start over for ever');
		gone = false;
		await page.getByRole('button', { name: 'Try again', exact: true }).click();
		await page.locator(SIGN_IN).waitFor();
		await context.close();
	}

	for (const language of ['en', 'th']) { // What the app does not say itself comes behind it: nothing on the screen needs it, and what does waits for it.
		const { context, page, broken } = await visitor(WIDE, { language });
		await context.addInitScript(() => { delete Navigator.prototype.serviceWorker; });
		const later = new Set([...list.languages.en.later, ...list.languages[language].later]);
		assert.ok(later.size, 'the page names the second part of a language');
		let on, lose = false; const line = new Promise((go) => { on = go; });
		await page.route((url) => later.has(url.pathname), async (route) => { await line; return lose ? route.abort('connectionreset') : route.continue(); });
		await page.goto(origin);
		await page.locator(SIGN_IN).fill('made_up_member');
		await page.locator('.login-auth-panel input[type="password"]').fill(PASSWORD);
		await page.keyboard.press('Enter');
		await page.locator(WRITE).fill('sent before the rest was here');
		await page.keyboard.press('Enter');
		const sent = page.locator('.chat-container .message').getByText('sent before the rest was here').first();
		await sent.waitFor();
		assert.deepEqual(await rawKeys(page), [], `the room, ${language}`);
		await sent.click({ button: 'right' });
		await page.locator('[role="menu"]').first().waitFor();
		assert.deepEqual(await rawKeys(page), [], `the menu of a message, ${language}`);
		await page.keyboard.press('Escape');
		await page.keyboard.press('Control+k');
		await page.locator('[role="dialog"]').first().waitFor();
		assert.deepEqual(await rawKeys(page), [], `search, ${language}`);
		await page.keyboard.press('Escape');
		const settings = page.locator('.settings-nav__list [role="tab"]').first();
		const gear = page.locator('.sb-foot-settings:visible').first();
		await gear.click();
		await page.waitForTimeout(2500);
		const sign = page.locator('.screen-on-its-way');
		assert.ok(await sign.isVisible(), 'nothing says that settings are on their way');
		assert.deepEqual(await rawKeys(page), [], `settings on their way, ${language}`);
		if (process.env.WABI_SMOKE_SCREENSHOTS) await page.screenshot({ path: `${process.env.WABI_SMOKE_SCREENSHOTS}/words-on-their-way-${language}.png` });
		lose = language === 'en'; // and once they get lost altogether
		on();
		if (lose) {
			await page.getByText(words.main_layout.screen_load_failed).first().waitFor();
			assert.equal(await settings.count(), 0);
			assert.deepEqual(await rawKeys(page), [], 'settings without their words');
			lose = false; // then they open by themselves
		}
		await settings.waitFor();
		assert.equal(await sign.count(), 0, 'the line stays');
		if (process.env.WABI_SMOKE_SCREENSHOTS) await page.screenshot({ path: `${process.env.WABI_SMOKE_SCREENSHOTS}/words-here-${language}.png` });
		assert.deepEqual(await rawKeys(page), [], `settings, ${language}`);
		assert.deepEqual(broken, []);
		await context.close();
	}

	{ // A flow map whose files get lost: its sketch stays, nobody is told off, and it plays with all its looks once the line is back.
		const owner = (await fetch(`${server.origin}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'made_up_owner', password: PASSWORD }) }).then((response) => response.json())).accessToken;
		const ask = (path, account, body) => fetch(server.origin + path, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${account}` }, body: JSON.stringify(body ?? {}) }).then((response) => response.json());
		const made = await ask('/api/channels', owner, { name: 'garden', channel_type: 'text' }), id = made.channelId ?? made.id;
		await ask(`/api/channels/${id}/join`, token);
		await ask('/api/messages', owner, { channel_id: id, content: 'Look:\n```flow\ntitle: Rain barrel\nRain -> Barrel -> Garden\n```' });
		assert.ok(list.flow.length && list.flowWindows.length, 'the page names the files of a flow map');
		const { context, page, asked, broken } = await visitor(WIDE);
		await context.addInitScript(() => { delete Navigator.prototype.serviceWorker; });
		let lose = true;
		await page.route((url) => [...list.flow, ...list.flowWindows].includes(url.pathname), (route) => lose ? route.abort('connectionreset') : route.continue());
		await page.goto(origin);
		await page.locator(SIGN_IN).fill('made_up_member');
		await page.locator('.login-auth-panel input[type="password"]').fill(PASSWORD);
		await page.keyboard.press('Enter');
		await page.locator(WRITE).waitFor();
		assert.deepEqual(asked.filter((path) => list.flowWindows.includes(path) || list.flow.includes(path)), [], 'nobody without a map loads anything for it');
		await page.locator(`.channel-item[data-channel-id="${id}"]:visible`).first().click();
		await page.locator('.flow-sketch').waitFor();
		await page.waitForTimeout(7000);
		assert.equal(await page.locator('.flow-place .flow').count(), 0, 'the player was lost');
		assert.equal(await page.getByText(words.main_layout.screen_load_failed).count(), 0, 'and nobody hears about it');
		lose = false;
		await page.evaluate(() => dispatchEvent(new Event('online')));
		await page.locator('.flow-place .flow').waitFor();
		const looks = () => page.locator('.flow-place .body').first().evaluate((shape) => getComputedStyle(shape).strokeWidth);
		assert.equal(await looks(), '1.6px', 'it has its styles');
		// The window to make one: said when it is lost, and there the next time.
		lose = true;
		await page.locator('.flow-place').getByRole('button', { name: words.flow.own_copy }).click();
		await page.getByText(words.flow.not_loaded).first().waitFor();
		lose = false;
		await page.locator('.flow-place').getByRole('button', { name: words.flow.own_copy }).click();
		await page.locator('.flow-maker .flow').waitFor();
		assert.deepEqual(broken, []);
		await context.close();
	}

	{ // The server was updated while a page was open: the old names are gone there.
		const { context, page } = await visitor(WIDE);
		await page.goto(origin);
		await page.locator(SIGN_IN).fill('made_up_member');
		await page.locator('.login-auth-panel input[type="password"]').fill(PASSWORD);
		await page.keyboard.press('Enter');
		await page.locator(WRITE).waitFor();
		await offlineCopyReady(page);
		await context.route((url) => built(url.href), (route) => route.fulfill({ status: 404, contentType: 'text/plain', headers: { 'cache-control': 'no-store' }, body: 'Not found' }));
		await page.locator('button:has-text("Notes")').first().click();
		await page.locator('.keep-notes-view, [class*="keep-notes"], [class*="notes-view"]').first().waitFor();
		assert.ok(await page.locator('.layout-root').isVisible(), 'the open page goes on');
		assert.equal(await page.getByText(words.main_layout.screen_load_failed).count(), 0);
		await context.close();
	}
	console.log('PASS: the first visit of the production build');
} catch (error) {
	if (process.env.WABI_SMOKE_SCREENSHOTS) await Promise.all(browser.contexts().flatMap((context) => context.pages()).map((page, at) => page.screenshot({ path: `${process.env.WABI_SMOKE_SCREENSHOTS}/first-visit-${at}.png` }).catch(() => undefined)));
	throw error;
} finally {
	await browser.close();
	await server.stop();
}
