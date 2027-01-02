// A community with an address of its own (WABI_COMMUNITY_PATH=test), with the production build that the server
// itself serves:
// - "/" is the opening page and names no server; "/test" is the community, with its name on the tab;
// - what it tells below the way in: down to "a place of your own" and back up without leaving "/", every picture
//   is there, it holds still when told to, speaks another language, and a look tried on stays on this page;
// - from a small phone to a very wide screen: the field is on the first screen, no words lie on the moon or a house;
// - an address, a wrong address, this very address and the last word of a place here;
// - somebody who was there before finds the place in the list, and one press leads back in;
// - an old link to a message and an invitation from before still open the community, which then shows its address;
// - the list of servers takes that address for the server it belongs to;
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
// With its scrollbars, as people have them: they take a piece of the page's width.
const browser = await chromium.launch({ env, ignoreDefaultArgs: ['--hide-scrollbars'], ...(own ? { executablePath: own } : { channel: 'chromium' }), args: ['--no-proxy-server', `--host-resolver-rules=MAP ${host} 127.0.0.1:${port}, MAP ${home} 127.0.0.1:${port}`, `--unsafely-treat-insecure-origin-as-secure=${origin}`] });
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
const inWindow = (page, selector) => waitForState(page, (at) => { const { top, bottom } = document.querySelector(at).getBoundingClientRect(); return top >= -1 && bottom <= innerHeight + 1; }, selector);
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
		assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), 'fits the window');
		for (const control of await page.locator('.public-page :is(a:not(.public-skip), button, input, select)').all()) {
			const { height } = await control.boundingBox();
			assert.ok(height >= 43.5, `big enough for a finger: ${height} px, ${await control.evaluate((node) => node.outerHTML.slice(0, 120))}`);
		}
		assert.ok((await page.locator('.public-header').boundingBox()).height < 80, 'one line at the top');
		await picture(page, `opening-${viewport === PHONE ? 'phone' : 'wide'}`);
		// With a word behind the "/" it would be an old link into the community, and loading it again would open that.
		await page.getByRole('button', { name: 'No address? Make a place of your own', exact: true }).click();
		await inWindow(page, '#own');
		if (viewport === WIDE) {
			assert.equal(await page.evaluate(() => {
				const evening = document.querySelector('.stop.crew');
				scrollTo({ top: evening.getBoundingClientRect().top + scrollY + 200, behavior: 'instant' });
				return Math.round(evening.querySelector('.clock').getBoundingClientRect().top);
			}), 28, 'the time stays in sight while one reads');
			// The evening is played once somebody looks. At its end every line is there and Theo has walked in.
			for (const [look, there] of [['.stop.crew .log', '.stop.crew .log > li:last-child:not(.waits, .types)'], ['.stop.loud .window', '.stop.loud li:last-child:not(.waits)']]) {
				await page.locator(look).evaluate((node) => node.scrollIntoView({ block: 'center', behavior: 'instant' }));
				await page.locator(there).waitFor();
			}
		}
		await page.getByRole('button', { name: 'Enter the address', exact: true }).click();
		await inWindow(page, '#address');
		assert.equal(await page.evaluate(() => document.activeElement.id), 'address');
		assert.equal(page.url(), `${origin}/`);
		for (const drawing of await page.locator('.public-page img').all()) {
			await drawing.scrollIntoViewIfNeeded();
			await drawing.evaluate((node) => node.decode());
		}
		await context.close();
	}
	{
		const { context, page } = await device();
		await page.goto(origin);
		await heading(page).waitFor();
		const ground = () => page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--w-bg').trim());
		const before = await ground();
		await page.getByRole('button', { name: 'Riso Zine', exact: true }).click();
		assert.notEqual(await ground(), before, 'the whole page tries the look on');
		// Out of sight nothing moves, and that empties no phone. What follows the reader down the page isn't moving by itself.
		const movesAt = async (selector, names) => {
			await page.locator(selector).evaluate((node) => node.scrollIntoView({ block: 'center', behavior: 'instant' }));
			await waitForState(page, (wanted) => {
				const moving = document.getAnimations().filter((one) => one.playState === 'running' && one.timeline === document.timeline).map((one) => one.animationName?.split('-').at(-1) ?? one.transitionProperty);
				return [...new Set(moving)].sort().join() === wanted;
			}, names);
		};
		await movesAt('.hall .cat', 'light,tail');
		await movesAt('.ways', '');
		await page.getByRole('button', { name: 'Stop everything moving', exact: true }).click();
		await page.getByRole('button', { name: 'Let it move', exact: true }).waitFor();
		await waitForState(page, () => !document.getAnimations().some((one) => one.playState === 'running' && one.timeline === document.timeline));
		const language = page.locator('.public-header select');
		await language.selectOption('es');
		await page.getByRole('heading', { name: 'Un sitio propio', exact: true }).waitFor();
		await language.selectOption('en');
		await page.getByRole('heading', { name: 'A place of your own', exact: true }).waitFor();
		await type(page, 'test');
		await atPlace(page);
		await signIn(page).waitFor();
		assert.equal(await ground(), before, 'the community keeps its look');
		await context.close();
	}
	{
		const { context, page } = await device();
		await page.goto(origin);
		await heading(page).waitFor();
		await page.evaluate(() => document.fonts.ready);
		for (const [width, height] of [[340, 640], [390, 844], [844, 390], [640, 360], [760, 600], [820, 1180], [1024, 600], [1133, 670], [1180, 746], [1366, 625], [1440, 900], [1536, 730], [1920, 950], [2560, 1300], [3440, 1300]]) {
			await page.setViewportSize({ width, height });
			assert.deepEqual(await page.evaluate(() => {
				const wrong = [], box = (node) => node.getBoundingClientRect(), edge = document.documentElement.clientWidth;
				if (document.documentElement.scrollWidth > edge) wrong.push(`the page can be pushed sideways: ${document.documentElement.scrollWidth} of ${edge}`);
				const words = [...document.querySelectorAll('.say h1, .say p')].flatMap((node) => { const range = document.createRange(); range.selectNodeContents(node); return [...range.getClientRects()]; });
				const scenery = [...document.querySelectorAll('#op-ring, .hill .art svg > g:has(.op-roof)')].map(box).filter(({ width }) => width);
				if (words.some((line) => scenery.some((one) => line.left < one.right && line.right > one.left && line.top < one.bottom && line.bottom > one.top))) wrong.push('words lie on the moon or on a house');
				for (const drawing of ['.hill .art', '.land']) if (box(document.querySelector(drawing)).left > 0 || box(document.querySelector(drawing)).right < edge) wrong.push(`${drawing} ends inside the window`);
				for (const [hill, sky] of [['.hill .op-a', '.scene'], ['.land .op-a', '.land']]) if (box(document.querySelector(hill)).top < box(document.querySelector(sky)).top) wrong.push(`the top of ${hill} is cut off`);
				if (innerHeight > 380 && box(document.querySelector('#address')).bottom > innerHeight) wrong.push('the field is below the first screen');
				return wrong;
			}), [], `${width} x ${height}`);
		}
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
			sessionStorage.clear();
		}, remembered);
		// Like a new window: it starts on the remembered one.
		await page.goto(origin);
		await heading(page).waitFor();
		assert.equal(await page.evaluate(() => sessionStorage.getItem('wabi.serverUrlOfTab')), remembered);
		await type(page, 'test');
		await atPlace(page);
		await signIn(page).waitFor();
		assert.equal(await page.evaluate(() => sessionStorage.getItem('wabi.serverUrlOfTab')), origin);
		assert.equal(await page.evaluate(() => localStorage.getItem('wabi.nextWindow.serverUrl')), remembered);
		await waitForState(page, (name) => document.title.includes(name), NAME);
		// Loading it again stays there, and the way back leads to the opening page.
		await page.reload();
		await signIn(page).waitFor();
		assert.equal(page.url(), place);
		await page.goBack();
		await heading(page).waitFor();
		await context.close();
	}

	{
		// The same place saved twice: once as it was, once as its address reads in the browser.
		const { context, page } = await device();
		await page.addInitScript((urls) => localStorage.setItem('wabi.savedServers.v1', JSON.stringify({
			entries: urls.map((url, order) => ({ url, localAlias: null, folderId: null, order, firstConnectedAt: 1, lastConnectedAt: 9 - order, lastUsername: 'theo', lastDbUserId: 1, hasRegisteredSession: true, hasGuestSession: false, frontendMetadata: null, launchPageBranding: null })),
			folders: []
		})), [origin, place]);
		await page.goto(origin);
		await heading(page).waitFor();
		assert.deepEqual(await page.locator('.places a').evaluateAll((links) => links.map((link) => link.href)), [place, place]);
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
	// Another tab has gone to another place since, and new tabs start there. This one still opens its own.
	const elsewhere = 'https://other-community.invalid', nextWindow = () => page.evaluate(() => localStorage.getItem('wabi.nextWindow.serverUrl'));
	await page.goto(origin);
	await known.waitFor();
	await page.evaluate((server) => { localStorage.setItem('wabi.nextWindow.serverUrl', server); localStorage.setItem('wabi.nextWindow.remember', 'true'); }, elsewhere);
	await known.click();
	await atPlace(page);
	await waitForAppShell(page);
	assert.equal(await nextWindow(), elsewhere);
	// In a new tab, what is pressed is what opens.
	const later = await context.newPage();
	await later.goto(origin);
	await heading(later).waitFor();
	assert.equal(await later.evaluate(() => sessionStorage.getItem('wabi.serverUrlOfTab')), elsewhere);
	await later.locator('.places a').filter({ hasText: `${host}/test` }).click();
	await atPlace(later);
	await waitForAppShell(later);
	assert.equal(await nextWindow(), origin);
	await later.close();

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

	// The list of servers in the app: the address that the browser shows here leads to this same server, and saves no second one.
	await page.getByRole('button', { name: 'Switch server', exact: true }).click();
	await page.getByRole('button', { name: 'Add server', exact: true }).click();
	const another = page.getByLabel('Open another server');
	await another.fill('ftp://files.example.org');
	await another.press('Enter');
	await page.getByRole('alert').filter({ hasText: "That's no address" }).waitFor();
	const invitation = `https://friends.example.org/join#invite=${'0'.repeat(64)}`;
	await another.fill(invitation.slice(0, -9));
	await another.press('Enter');
	await page.getByRole('alert').filter({ hasText: "This isn't an invitation from Wabi" }).waitFor();
	// Cut off before the "#" it still is an invitation, no server of that name.
	await another.fill('friends.example.org/join');
	await another.press('Enter');
	await page.getByRole('alert').filter({ hasText: "This isn't an invitation from Wabi" }).waitFor();
	const saved = () => page.evaluate(() => JSON.parse(localStorage.getItem('wabi.savedServers.v1')).entries.map(({ url }) => url));
	// Nobody answers there: it says so, keeps what was typed and saves nothing.
	await page.route('https://gone.example.org/**', (route) => route.abort());
	await another.fill('gone.example.org/test');
	await another.press('Enter');
	await page.getByRole('alert').filter({ hasText: "This server doesn't answer" }).waitFor();
	assert.equal(await another.inputValue(), 'gone.example.org/test');
	assert.deepEqual(await saved(), [origin]);
	await page.route('https://friends.example.org/join', (route) => route.fulfill({ contentType: 'text/html', body: 'The page for invitations there' }));
	// An answer that comes after "Cancel", after more typing or after the list was closed opens nothing any more.
	const addServer = () => page.getByRole('button', { name: 'Add server', exact: true }).click();
	const ways = {
		cancelled: async () => { await page.getByRole('button', { name: 'Cancel', exact: true }).click(); await addServer(); },
		'typed on': () => another.fill('slow.example.org/tes'),
		closed: async () => { await page.keyboard.press('Escape'); await page.keyboard.press('Escape'); await another.waitFor({ state: 'detached' }); await page.getByRole('button', { name: 'Switch server', exact: true }).click(); await addServer(); }
	};
	const slow = 'https://slow.example.org/api/setup/status';
	for (const [way, leave] of Object.entries(ways)) {
		let held;
		await page.route(slow, (route) => { held = route; });
		await another.fill('slow.example.org/test');
		await Promise.all([page.waitForRequest(slow, { timeout: 15_000 }), another.press('Enter')]);
		for (let i = 0; !held && i < 50; i++) await page.waitForTimeout(100);
		await leave();
		const answered = page.waitForResponse(slow, { timeout: 15_000 });
		await held.fulfill({ json: { setupRequired: false, communityPath: '/test' }, headers: { 'access-control-allow-origin': '*' } });
		await (await answered).finished();
		await page.waitForTimeout(500);
		assert.equal(page.url(), place, way);
		assert.deepEqual(await saved(), [origin], way);
		await page.unroute(slow);
	}
	await another.fill(invitation.replace('https://', ''));
	await Promise.all([page.waitForURL(invitation), another.press('Enter')]);
	await page.goto(place);
	await waitForAppShell(page);
	await page.getByRole('button', { name: 'Switch server', exact: true }).click();
	await page.getByRole('button', { name: 'Add server', exact: true }).click();
	await another.fill(place);
	await Promise.all([page.waitForEvent('load'), another.press('Enter')]);
	await waitForAppShell(page);
	assert.deepEqual(await saved(), [origin]);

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
		// The worker also keeps what the page asked for besides, so the list has to be in there, not be all there is.
		const kept = name ? (await (await caches.open(name)).keys()).map(({ url }) => new URL(url).pathname) : [];
		return Boolean(navigator.serviceWorker.controller && list.assets.every((path) => kept.includes(path)) && shell && await (await caches.open(shell)).match('/'));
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
