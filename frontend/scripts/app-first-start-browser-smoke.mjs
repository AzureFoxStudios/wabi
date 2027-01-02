// The app on its first start: nobody has picked a server, so nobody may be asked anything. On a computer that is
// the page "start or join", on a phone the sign-in page. There a server is picked, and the sign-in page shows that
// server's name, logo and rules. After a change to another one, that one's, also when the first one answers late.
// A sign-in kept from before anybody had to pick is handed to nobody, and stays where it is.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { chromium } from 'playwright';
import { emptyServer } from './disposable-server.mjs';

const shots = await mkdtemp(`${process.env.WABI_E2E_SHOTS ?? tmpdir()}/wabi-app-first-start-`);
const password = 'Local-fixture-only-3200!';
/** A community with a name of its own; `mode` says who may make an account there. */
async function community(name, mode, logo) {
	const server = await emptyServer();
	const ask = async (path, body, token) => {
		const form = body instanceof FormData;
		const response = await fetch(`${server.origin}/api${path}`, { method: body ? 'POST' : 'GET', headers: { ...(form ? {} : { 'Content-Type': 'application/json' }), ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: form ? body : body ? JSON.stringify(body) : undefined });
		const said = await response.json().catch(() => null);
		assert.ok(response.ok, `${path}: ${response.status} ${JSON.stringify(said)}`);
		return said;
	};
	const { accessToken } = await ask('/auth/register', { username: 'Mira', handle: 'mira', password });
	const wears = { displayName: name };
	if (logo) {
		const form = new FormData();
		form.append('file', new File([logo], 'logo.webp', { type: 'image/webp' }));
		wears.iconUrl = (await ask('/upload', form, accessToken)).fileUrl;
	}
	const now = await ask('/admin/policies/frontend_app_metadata', undefined, accessToken);
	await ask('/admin/policies/frontend_app_metadata', { ...now.config, ...wears }, accessToken);
	const open = mode === 'open';
	await ask('/admin/policies/auth_policy', { mode, allowGuest: open, allowRegister: open, emailVerifyRequired: false }, accessToken);
	return server;
}
const day = await community('Day Crew', 'open'), night = await community('Night Crew', 'closed', readFileSync(new URL('../static/wabi-logo-small.webp', import.meta.url)));
const bare = await emptyServer(); // nobody has an account there
const browser = await chromium.launch();
/** Where the app files things before a server is picked (serverUrl.ts), and a sign-in from before that lies there. */
const DRAWER = 'https://wabi.chat', old = encodeURIComponent(DRAWER);
const token = ['{"alg":"none"}', JSON.stringify({ sub: '1', username: 'mira', jti: 'kept.1', exp: 1_700_000_000 }), 'x'].map((part) => Buffer.from(part).toString('base64url')).join('.');
const KEPT = { [`wabi_username:${old}`]: 'mira', [`wabi_db_user_id:${old}`]: '1' };
const PHONE = { viewport: { width: 400, height: 860 }, isMobile: true, hasTouch: true, userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/130.0.0.0 Mobile Safari/537.36' };
const COMPUTER = { viewport: { width: 1100, height: 760 } };
const host = (server) => new URL(server.origin).host;
/** The app's window. The page comes from one of the servers here; for the app it is a file of its own. */
async function app(options, kept = null) {
	const context = await browser.newContext({ deviceScaleFactor: 2, ...options }), page = await context.newPage();
	// Whatever it asks outside is written down below, and never leaves.
	await context.route((url) => url.hostname !== '127.0.0.1', (route) => route.abort());
	await page.addInitScript(({ kept, pair, drawer }) => {
		window.storeTouched = [];
		window.__TAURI_INTERNALS__ = {
			metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main', windowLabel: 'main' } },
			transformCallback: () => 0,
			invoke: async (name, args) => {
				if (name === 'get_platform') return 'linux';
				if (kept && name === 'secure_auth_get') return args.serverScope === drawer ? pair : null;
				if (name === 'secure_auth_set' || name === 'secure_auth_delete') { window.storeTouched.push(name); return null; }
				throw new Error(`${name} is not played here`);
			}
		};
		for (const [key, value] of Object.entries(kept ?? {})) localStorage.setItem(key, value);
	}, { kept, pair: { accessToken: token, refreshToken: 'kept-from-before' }, drawer: DRAWER });
	const asked = [];
	page.on('request', (request) => { const url = new URL(request.url()); if (/^https?:$/.test(url.protocol)) asked.push(`${url.host}${url.pathname}`); });
	await page.goto(`${day.origin}/`);
	return { page, asked, field: page.locator('#login-connection-domain') };
}
async function nobodyAsked(page, asked, picture) {
	await page.evaluate(() => window.dispatchEvent(new Event('focus'))); // coming back to the app renews a sign-in
	await page.waitForTimeout(4000);
	await page.screenshot({ path: `${shots}/${picture}.png` });
	assert.deepEqual(asked.filter((url) => !url.startsWith(host(day))), [], 'nobody outside is asked');
	// The start script (app.html) asks its own page for the look. In the app that is the app itself: nothing goes out.
	assert.deepEqual(asked.filter((url) => /\/api\/|\/socket\.io\//.test(url) && url !== `${host(day)}/api/public/launch-page`), [], 'and no server about itself');
}
async function asksForServer(page, field) {
	await field.waitFor({ timeout: 30_000 }).catch(async (error) => { await page.screenshot({ path: `${shots}/failed.png` }); throw error; });
	assert.equal(await field.inputValue(), '', 'no server stands in the field');
	assert.equal(await field.getAttribute('placeholder'), 'wabi.example.org');
}
const pick = async (field, server) => { await field.fill(server.origin); await field.press('Enter'); await field.waitFor({ state: 'detached' }); };
const change = (page) => page.locator('.login-change-server').first().click();
const named = (page, name) => page.waitForFunction((name) => document.querySelector('.login-title')?.textContent === name, name, { timeout: 15_000 });
try {
	// On a computer, without and with a sign-in from before.
	for (const [kept, picture] of [[null, '1-computer'], [KEPT, '1-computer-kept']]) {
		const { page, asked } = await app(COMPUTER, kept);
		await page.waitForURL('**/host');
		await page.locator('h1').waitFor();
		await nobodyAsked(page, asked, picture);
		await page.context().close();
	}
	// On a phone with one: whoever signed in with the form once, and whoever came by an invitation and never saw it.
	for (const [kept, picture] of [[{ ...KEPT, wabi_has_logged_in: 'true' }, '2-phone-kept'], [KEPT, '2-phone-kept-invited']]) {
		const { page, asked, field } = await app(PHONE, kept);
		await asksForServer(page, field);
		await nobodyAsked(page, asked, picture);
		assert.deepEqual(await page.evaluate((key) => [localStorage.getItem(key), window.storeTouched], `wabi_username:${old}`), ['mira', []], 'what is kept stays as it is');
		await page.context().close();
	}
	{
		const { page, asked, field } = await app(PHONE);
		await asksForServer(page, field);
		await nobodyAsked(page, asked, '2-phone');

		await pick(field, night);
		await named(page, 'Night Crew');
		await page.locator('form.auth-form').waitFor();
		await page.waitForFunction(() => !/Create a registered account/.test(document.body.innerText), undefined, { timeout: 15_000 });
		assert.ok(asked.some((url) => url === `${host(night)}/api/public/launch-page`), 'the picked server is asked for its look');
		await page.waitForFunction((from) => { const logo = document.querySelector('.login-logo'); return logo?.currentSrc.startsWith(from) && logo.naturalWidth > 0; }, `${night.origin}/uploads/`, { timeout: 15_000 });
		await page.screenshot({ path: `${shots}/3-night-crew.png` });

		await change(page);
		await pick(field, day);
		await named(page, 'Day Crew');
		await page.locator('.auth-alt-prompt .auth-link').first().waitFor();
		assert.match(await page.locator('body').innerText(), /Create a registered account/, 'this one takes new people');
		await page.screenshot({ path: `${shots}/4-day-crew.png` });
		await page.getByRole('button', { name: /guest/i }).first().click();
		await page.getByRole('button', { name: /QR/ }).click();
		assert.equal((await page.locator('.qr-url').textContent()).trim(), day.origin, 'the code leads to the server that was picked');
		assert.deepEqual(asked.filter((url) => !url.startsWith(host(day)) && !url.startsWith(host(night))), [], 'only the two that were picked');
		await page.context().close();
	}
	{
		// A picked server nobody has an account on yet opens its set-up. Whoever mistyped gets out again.
		const { page, field } = await app(PHONE);
		await asksForServer(page, field);
		await pick(field, bare);
		await page.locator('.first-steps .login-server-address', { hasText: host(bare) }).waitFor({ timeout: 15_000 });
		await page.screenshot({ path: `${shots}/5-nobody-there.png` });
		// And an answer that comes in after the next server was picked is dropped.
		await page.route(`${night.origin}/api/**`, async (route) => { await new Promise((done) => setTimeout(done, 3000)); await route.continue().catch(() => {}); });
		await change(page);
		await pick(field, night);
		await change(page);
		await pick(field, day);
		await named(page, 'Day Crew');
		await page.waitForTimeout(4000);
		await named(page, 'Day Crew');
		assert.match(await page.locator('body').innerText(), /Create a registered account/, 'the late answer changed nothing');
		await page.context().close();
	}
	console.log(`app first start: ok (${shots})`);
} finally {
	await browser.close();
	await Promise.all([day.stop(), night.stop(), bare.stop()]);
}
