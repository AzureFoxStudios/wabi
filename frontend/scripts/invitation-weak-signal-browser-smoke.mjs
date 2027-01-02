// An invitation on a weak signal, with the production build that the server itself serves. A line between
// browser and server keeps files back or cuts them off for as long as this script says:
// - the start screen names the place and says that it is loading while the big files are still missing;
// - the page asks for all of its own files at once;
// - "Join" does not stand in line behind the files of the app, and the bar moves with every piece;
// - the next start screen speaks to somebody who has just joined, and makes room for the app, also when
//   the end of that page comes long after everything else;
// - a stylesheet that gets lost comes again by itself, and one that is gone from the server holds nothing up;
// - a script that gets lost: the page starts over by itself, still with the invitation. One that stays away ends
//   in "Try again", which does the same;
// - no signal at all after "Join": the page stays and goes on by itself, and Back does not lead to it;
// - all of this also when the small room (first-room-browser-smoke.mjs) does not make it here;
// - an invitation to another server counts only there, never under this address;
// - "I'm somebody else" signs the first person out.
// Needs `STATIC_BUILD=1 npm run build` before the server is built. Made-up accounts only.
import assert from 'node:assert/strict';
import http from 'node:http';
import { chromium, devices } from 'playwright';
import { emptyServer } from './disposable-server.mjs';

const PASSWORD = 'Local-fixture-only-3200!';
const server = await emptyServer();
const post = async (path, body, token) => {
	const response = await fetch(`${server.origin}/api${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) }, body: JSON.stringify(body) });
	assert.ok(response.ok, `${path}: ${response.status}`);
	return response.json();
};

/**
 * 'all' keeps a file back, 'half' lets its first half through, 'end' keeps the last script of a page back,
 * 'cut' breaks the connection, 'gone' says there is no such file.
 */
let trouble = () => undefined;
/** The small room after "Join" has a check of its own. Here it never arrives, and the app itself is waited for. */
let withoutRoom = [];
const waiting = new Map();
const letGo = () => { trouble = () => undefined; for (const go of waiting.values()) go(); waiting.clear(); };
const line = http.createServer((request, response) => {
	const { hostname, port, pathname } = new URL(request.url, server.origin);
	const headers = { ...request.headers };
	if (headers.accept?.startsWith('text/html')) delete headers['accept-encoding']; // 'end' has to find its place
	const on = http.request({ hostname, port, path: request.url, method: request.method, headers }, async (answer) => {
		const kind = withoutRoom.includes(pathname) ? 'gone' : trouble(pathname);
		if (kind === 'cut') return void response.destroy();
		if (kind === 'gone') return void response.writeHead(404).end();
		response.writeHead(answer.statusCode, answer.headers);
		if (!kind) return void answer.pipe(response);
		const body = Buffer.concat(await answer.toArray()), first = kind === 'half' ? body.length >> 1 : kind === 'end' ? body.lastIndexOf('<script') : 0;
		if (first) response.write(body.subarray(0, first));
		await new Promise((go) => waiting.set(pathname, go));
		response.end(body.subarray(first));
	});
	on.on('error', () => response.destroy());
	request.pipe(on);
});
line.on('upgrade', (request, socket) => socket.destroy()); // the live connection does without
await new Promise((resolve) => line.listen(0, '127.0.0.1', resolve));

// Plain http in a home network is where these links lead, so nothing a browser does only for https helps here.
const home = `192.168.1.23:${line.address().port}`;
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/proxy/i.test(name)));
const browser = await chromium.launch({ env, executablePath: process.env.WABI_SMOKE_CHROMIUM_PATH || undefined, args: ['--no-proxy-server', '--host-resolver-rules=MAP 192.168.1.23 127.0.0.1'] });
const phone = async () => {
	const page = await (await browser.newContext({ ...devices['Pixel 7'], locale: 'en-US' })).newPage(), asked = new Set(), broken = [];
	page.setDefaultTimeout(30_000);
	page.on('request', (request) => asked.add(new URL(request.url()).pathname));
	page.on('pageerror', (error) => broken.push(error.message));
	return { page, asked, broken, start: page.locator('#wabi-boot-shell') };
};
const until = async (what, holds) => { for (let wait = 0; !await holds(); wait++) { assert.ok(wait < 300, what); await new Promise((resolve) => setTimeout(resolve, 100)); } };
const SLOW = 'Still loading. A weak signal makes this slow.';

try {
	const owner = await post('/auth/register', { username: 'made_up_owner', password: PASSWORD, communityName: 'Kitchen table' });
	const invite = async () => `http://${home}/join#invite=${(await post('/invites', { expiresInHours: 1 }, owner.accessToken)).token}`;
	const html = await (await fetch(`${server.origin}/join`)).text();
	const files = JSON.parse(/const files = (\{.*\});/.exec(html)?.[1] ?? 'null');
	assert.ok(files?.join?.length, 'the page names the files of an invitation; the server needs a static build');
	const app = [...files.door, ...files.app, ...files.languages.en.app];
	withoutRoom = files.room.filter((path) => !app.includes(path)); // the app needs the others too
	assert.ok(withoutRoom.length);
	const sizes = new Map(await Promise.all(app.map(async (path) => [path, (await (await fetch(server.origin + path)).arrayBuffer()).byteLength])));
	const [biggest] = [...sizes].sort((a, b) => b[1] - a[1])[0], total = [...sizes.values()].reduce((sum, size) => sum + size, 0);

	{
		const { page, asked, broken, start } = await phone();
		// None of the big files is here yet.
		trouble = (path) => path.startsWith('/_app/immutable/') ? 'all' : undefined;
		await page.goto(await invite(), { waitUntil: 'commit' });
		await until('something is on the screen', () => page.evaluate(() => performance.getEntriesByName('first-contentful-paint').length > 0));
		await start.getByText('Kitchen table', { exact: true }).waitFor();
		await start.getByText("You're invited. This page is loading.", { exact: true }).waitFor();
		await start.getByText(SLOW, { exact: true }).waitFor();
		for (const word of ['Shell', 'Session', 'Try again', 'Work offline']) assert.equal(await start.getByText(word, { exact: true }).isVisible(), false, word);
		assert.deepEqual(files.join.filter((path) => !asked.has(path)), [], 'all files of the page are asked for at once');
		const rail = () => page.locator('#wabi-boot-fill').evaluate((fill) => fill.getBoundingClientRect().width);
		const before = await rail();
		for (const [path, go] of [...waiting]) { waiting.delete(path); go(); }
		await until('the rail follows the files that have arrived', async () => await rail() > before);
		letGo();

		// Somebody types, and the app's files begin to come: the first half of each, then nothing more.
		await page.locator('#new-name').waitFor();
		assert.deepEqual([...asked].filter((path) => /\/nodes\//.test(path) && !files.join.includes(path)), [], 'and none is found out about later');
		assert.equal(await page.locator('link[data-wabi-look]').evaluateAll((links) => links.every((link) => link.media === 'all')), true, 'the page has its styles');
		assert.equal(await page.locator('#new-name').evaluate((field) => getComputedStyle(field).borderTopWidth), '1px', 'the field has its edge before anything of the app is here');
		// What the small room shares with the app comes at once and stands in no line.
		trouble = (path) => app.includes(path) && !files.room.includes(path) ? 'half' : undefined;
		await page.locator('#new-name').fill('Mia');
		await until('typing starts the download', () => waiting.size > 0);
		await page.waitForTimeout(1000);
		assert.equal(waiting.size, 1, 'one file at a time while somebody types');
		await page.locator('#new-password').fill(PASSWORD);
		await page.getByRole('button', { name: 'Join', exact: true }).click();
		await page.getByText("You're in, Mia").waitFor();
		await until('then more at once', () => waiting.size >= 4);
		await page.waitForTimeout(1000);
		assert.equal(waiting.size, 4, 'two of the six connections stay free');
		trouble = (path) => path === biggest ? 'half' : undefined;
		for (const [path, go] of [...waiting]) if (path !== biggest) { waiting.delete(path); go(); }
		const bar = page.getByRole('progressbar'), others = 100 * (1 - sizes.get(biggest) / total);
		await until('the bar counts what is here of a file', async () => Number(await bar.getAttribute('aria-valuenow')) > others + 5);
		assert.ok(waiting.has(biggest), 'and that file is not all here');
		await until('the room to go to is known', () => page.evaluate(() => [localStorage, sessionStorage].some((kept) => kept.getItem('wabi.pendingChannelNavigation.v1'))));

		// All here. The app opens; the end of its page is still on the way.
		letGo();
		trouble = (path) => path === '/' ? 'end' : undefined;
		const joined = page.locator('#wabi-boot-shell[data-boot-calm="joined"]');
		await joined.getByText("You're in. One moment.", { exact: true }).waitFor();
		await joined.getByText('Kitchen table', { exact: true }).waitFor();
		await joined.getByText(SLOW, { exact: true }).waitFor();
		assert.equal(await joined.getByText('Work offline', { exact: true }).isVisible(), false);
		letGo();
		await start.waitFor({ state: 'detached' });
		await page.locator('.composer__input').waitFor();
		assert.equal(await page.evaluate(() => sessionStorage.getItem('wabi.join.joined')), null, 'the next start is one like any other');
		assert.deepEqual(broken, []);
		await page.context().close();
	}

	{ // Stylesheets that get lost are asked for again until they are here.
		const { page } = await phone(), cut = new Map();
		trouble = (path) => {
			if (!path.endsWith('.css') || cut.get(path) === 3) return undefined;
			cut.set(path, (cut.get(path) ?? 0) + 1);
			return 'cut';
		};
		await page.goto(await invite(), { waitUntil: 'commit' });
		await page.locator('#new-name').waitFor();
		const looks = await page.locator('link[data-wabi-look]').evaluateAll((links) => links.map((link) => [new URL(link.href).pathname, link.media, link.sheet?.cssRules.length > 0]));
		assert.equal(looks.length, files.styles.join.length);
		assert.ok(looks.every(([path, media, rules]) => cut.get(path) === 3 && media === 'all' && rules), JSON.stringify(looks));
		letGo();
		await page.context().close();
	}

	{ // One that is gone from the server: the page opens without it.
		const { page } = await phone(), [gone] = files.styles.join;
		trouble = (path) => path === gone ? 'gone' : undefined;
		await page.goto(await invite(), { waitUntil: 'commit' });
		await page.locator('#new-name').waitFor();
		letGo();
		await page.context().close();
	}

	{ // Some browsers ask again for a lost script by themselves. The page is open then, and nothing loads it anew under somebody's hands.
		const { page } = await phone(), kept = [];
		let hold = true;
		await page.route('**/_app/immutable/**', async (route) => {
			if (hold && route.request().resourceType() === 'fetch') await new Promise((go) => kept.push(go));
			await route.continue();
		});
		// What such a browser says about the first try, before the app's own code runs.
		await page.addInitScript(() => document.addEventListener('DOMContentLoaded', () => { void Promise.reject(new TypeError('Importing a module script failed.')); }));
		await page.goto(await invite(), { waitUntil: 'commit' });
		await page.locator('#new-name').waitFor();
		await until('the start had begun to look after its files', () => kept.length > 0);
		await page.evaluate(() => { window.before = true; });
		hold = false;
		for (const go of kept) go();
		await page.waitForTimeout(3000);
		assert.equal(await page.evaluate(() => window.before), true, 'the page stays');
		assert.ok(await page.locator('#new-name').isVisible(), 'with its form');
		await page.context().close();
	}

	{ // Joined, and then the signal is gone. It comes back, and only then the app opens.
		const { page } = await phone();
		await page.goto(await invite());
		await page.locator('#new-name').waitFor();
		trouble = (path) => app.includes(path) ? 'cut' : undefined;
		await page.locator('#new-name').fill('Noah');
		await page.locator('#new-password').fill(PASSWORD);
		await page.getByRole('button', { name: 'Join', exact: true }).click();
		await page.getByText("You're in, Noah").waitFor();
		trouble = () => 'cut';
		await page.waitForTimeout(20_000); // four tries, and nobody answers
		assert.ok(await page.getByText("You're in, Noah").isVisible(), 'it stays where it is');
		letGo();
		await page.locator('.composer__input').waitFor({ timeout: 60_000 });
		await page.goBack().catch(() => undefined);
		assert.notEqual(new URL(page.url()).pathname, '/join', 'the way back does not lead to a page that loads for ever');

		// The same phone, another person: they never come in as the first one.
		await page.goto(await invite());
		await page.getByRole('button', { name: "I'm somebody else" }).click();
		await page.getByText('This signs Noah out on this device.').waitFor();
		await page.getByRole('button', { name: 'Sign in' }).click();
		await page.locator('.auth-form').waitFor();
		assert.equal(await page.evaluate(() => [sessionStorage, localStorage].some((kept) => Object.keys(kept).some((key) => /auth_token/.test(key) && kept.getItem(key)))), false, 'the first person is signed out');
		await page.context().close();
	}

	{ // All files are here before "Join", and the signal goes with the answer: the page stays until somebody is there.
		const { page } = await phone();
		await page.goto(await invite());
		const all = app.map((path) => page.waitForResponse((response) => new URL(response.url()).pathname === path).then((response) => response.finished()));
		await page.locator('#new-name').fill('Zoe');
		await page.locator('#new-password').fill(PASSWORD);
		await Promise.all(all);
		trouble = (path) => path === '/api/auth/register' ? undefined : 'cut';
		await page.getByRole('button', { name: 'Join', exact: true }).click();
		await page.getByText("Your friend's computer doesn't answer.").waitFor();
		assert.equal(new URL(page.url()).pathname, '/join');
		letGo();
		await page.locator('.composer__input').waitFor({ timeout: 60_000 });
		await page.context().close();
	}

	{ // Somebody sends a link with this address and another server's invitation in it.
		const { page } = await phone(), others = [];
		page.on('request', (request) => { if (request.url().includes('other.example')) others.push(request.url()); });
		await page.goto(`http://${home}/join#ticket=${encodeURIComponent(`https://other.example/join#invite=${'a'.repeat(64)}`)}`);
		await page.getByRole('heading', { name: "That link doesn't work" }).waitFor();
		assert.equal(await page.locator('#new-password').count(), 0);
		assert.deepEqual(others, [], 'and that server hears nothing');
		await page.context().close();
	}

	{ // From a page of the app to an invitation and back, as the desktop app does it: each has its own sheets, so the app loads anew.
		const { page, broken } = await phone();
		const go = async (to) => {
			await page.evaluate((to) => { window.before = true; const link = Object.assign(document.createElement('a'), { href: to, id: 'go' }); document.querySelector('.app-content-layer, .public-page').append(link); link.click(); }, to);
			await page.waitForURL((url) => url.pathname === to, { waitUntil: 'commit' });
		};
		const anew = () => page.evaluate(() => !window.before).catch(() => false);
		await page.goto(`http://${home}/privacy`);
		await page.locator('.public-page').waitFor();
		await go('/join');
		await page.getByRole('heading', { name: 'Open your invitation again' }).waitFor();
		assert.equal(await anew(), false, 'the way there is one inside the page');
		await page.goBack();
		await until('Back loads the app anew', anew);
		await page.locator('.public-page').waitFor();
		assert.equal(new URL(page.url()).pathname, '/privacy');
		await go('/join');
		await page.getByRole('heading', { name: 'Open your invitation again' }).waitFor();
		await go('/terms');
		await until('so does a link', anew);
		await page.locator('.public-page').waitFor();

		// An address that leads nowhere has no layout around it, and the way out of it loads anew too.
		await page.goto(`http://${home}/nowhere/at/all`);
		await page.locator('#error-title').waitFor();
		await page.evaluate(() => { window.before = true; });
		await page.getByRole('navigation').getByRole('link', { name: 'Privacy' }).click();
		await until('a link on the error page loads anew', anew);
		await page.locator('.public-page').waitFor();
		assert.deepEqual(broken, []);
		await page.context().close();
	}

	// A script that gets lost: no browser asks for it again by itself, so the page fetches it and starts over, and says
	// so when that takes long. Without the first of these nothing starts. Without the second, the invitation's own,
	// everything does and would end in an error page.
	for (const script of [/"(\/_app\/immutable\/entry\/app\.[^"]+\.js)"/.exec(html)[1], files.join.find((path) => /\/nodes\/(?![01]\.)[^/]+\.js$/.test(path))]) {
		const { page, start } = await phone();
		trouble = (path) => path === script ? 'cut' : undefined;
		await page.goto(await invite(), { waitUntil: 'commit' });
		const lost = start.getByText('Part of this page got lost on the way.', { exact: true });
		await lost.waitFor();
		assert.equal(await page.locator('#error-title').count(), 0, 'no error page');
		assert.equal(await start.getByText('Work offline', { exact: true }).isVisible(), false);
		letGo();
		await page.locator('#new-name').waitFor(); // the form: the page still has the invitation
		await page.context().close();
	}

	{ // One that stays away although the server answers: three more starts, then the page stands still, and its button works.
		const { page, start } = await phone(), script = files.join.find((path) => /\/nodes\/(?![01]\.)[^/]+\.js$/.test(path));
		let starts = 0;
		page.on('domcontentloaded', () => starts++);
		trouble = (path) => path === script ? 'gone' : undefined;
		await page.goto(await invite(), { waitUntil: 'commit' });
		const lost = start.getByText('Part of this page got lost on the way.', { exact: true });
		for (let wait = 0; !(starts === 4 && await lost.isVisible().catch(() => false)); wait++) { assert.ok(wait < 600, `it says why (${starts} starts)`); await page.waitForTimeout(100); }
		await page.waitForTimeout(3000);
		assert.equal(starts, 4, 'the page does not start over for ever');
		letGo();
		await start.getByRole('button', { name: 'Try again' }).click();
		await page.locator('#new-name').waitFor();
		await page.context().close();
	}
	console.log('PASS: an invitation on a weak signal');
} catch (error) {
	if (process.env.WABI_SMOKE_SCREENSHOTS) await Promise.all(browser.contexts().flatMap((context) => context.pages()).map((page, at) => page.screenshot({ path: `${process.env.WABI_SMOKE_SCREENSHOTS}/invitation-${at}.png` }).catch(() => undefined)));
	throw error;
} finally {
	await browser.close();
	line.close();
	line.closeAllConnections();
	await server.stop();
}
