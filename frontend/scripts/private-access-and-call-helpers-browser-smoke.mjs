// Admin › Private access says why a device does not get in, Admin › Infrastructure has the owner's
// call helper switch, and the desktop card answers a guest and a held key plainly. Desktop and
// phone width, in every language Wabi ships. It starts an empty server of its own with made-up
// accounts. The desktop app is stood in for by its two commands; the app itself is not tried here.
// WABI_SMOKE_SCREENSHOTS names a folder for pictures.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createServer } from 'vite';
import { emptyServer } from './disposable-server.mjs';
import { waitForAppShell } from './smoke-shell.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const pictures = process.env.WABI_SMOKE_SCREENSHOTS;
const server = await emptyServer();
const backend = server.origin;
let browser, vite;

async function api(path, { token, method = 'POST', body } = {}) {
	const response = await fetch(`${backend}/api${path}`, {
		method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
		body: body === undefined ? undefined : JSON.stringify(body)
	});
	return { status: response.status, body: await response.json().catch(() => null) };
}
async function register(username) {
	const { status, body } = await api('/auth/register', { body: { username, password: 'Local-fixture-only-3200!' } });
	assert.equal(status, 200, `register ${username}`);
	return { id: body.user.id, name: body.user.username, token: body.accessToken };
}

try {
	const owner = await register('owner_fixture');
	assert.equal((await api('/admin/policies/auth_policy', { token: owner.token, body: { mode: 'open', allowGuest: true, allowRegister: true, emailVerifyRequired: false } })).status, 200);
	const member = await register('member_fixture');
	const holder = await register('holder_fixture');
	const guestAnswer = (await api('/auth/guest', { body: { username: 'guest_fixture' } })).body;
	const guest = { id: guestAnswer.user.id, name: guestAnswer.user.username, token: guestAnswer.accessToken };
	const HELD = 'd'.repeat(64);
	for (const [who, key] of [[owner, 'a'.repeat(64)], [member, 'b'.repeat(64)], [holder, HELD]]) {
		assert.equal((await api('/addons/tailcat/keys', { token: who.token, body: { publicKey: key, label: 'kitchen laptop' } })).status, 200);
	}
	// A call helper paired with the owner's code.
	const code = (await api('/nodes/pairing-tokens', { token: owner.token, body: { label: 'helper', capabilities: ['media_relay'] } })).body.token;
	assert.equal((await api('/nodes/join', { body: { token: code, displayName: 'Attic machine', publicKey: 'fixture', reachability: 'outbound_only' } })).status, 200);

	process.env.VITE_SOCKET_URL = backend;
	process.env.VITE_WABI_LOCAL_MOCK = '0';
	vite = await createServer({ root, logLevel: 'error', cacheDir: process.env.WABI_SMOKE_VITE_CACHE || undefined, server: { host: '127.0.0.1', port: 0, open: false } });
	await vite.listen();
	browser = await chromium.launch({ executablePath: process.env.WABI_SMOKE_CHROMIUM_PATH || undefined });

	async function open(account, viewport) {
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

	// ── Admin pages ────────────────────────────────────────────────────────
	const page = await open(owner, { width: 1440, height: 1000 });
	// The member is banned for real through the app's own connection; the other states are added
	// to the server's answer, because no screen can make them.
	const rows = (extra) => extra.map(([ownerAccess, allowed], index) => ({
		id: `extra-${index}`, userId: 900 + index, publicKey: `nodekey:${String(index).repeat(64)}`, label: null,
		createdAt: '2026-12-01T00:00:00Z', allowed, ownerAccess
	}));
	await page.route('**/api/addons/tailcat/status', async (route) => {
		const response = await route.fetch();
		const body = await response.json();
		body.keys.push(...rows([['guest', true], ['bot', true], ['no_account', true], ['inactive', true], ['unknown', true], ['something-new', true], ['banned', false]]));
		await route.fulfill({ response, json: body });
	});
	await page.evaluate(async (id) => {
		const { socket } = await import('/src/lib/socket.ts');
		let current; socket.subscribe((value) => { current = value; })();
		await new Promise((resolve, reject) => {
			current.once('admin-ban-success', resolve);
			current.once('admin-ban-error', (answer) => reject(new Error(answer.error)));
			current.emit('admin-ban-user', { requestId: 'smoke', targetUserId: id, reason: '' });
		});
	}, member.id);

	await page.getByRole('button', { name: 'Settings', exact: true }).click();
	const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
	await settings.getByRole('tab', { name: 'Admin', exact: true }).click();
	await settings.locator('.admin-launcher .admin-destination').first().click();
	const pages = page.locator('.admin-center-stage nav button');
	await pages.first().waitFor();
	// Both panels are on this page. Its first opening compiles it, which takes long next to other checks.
	const labels = (await pages.allInnerTexts()).map((text) => text.trim());
	const infrastructure = labels.findIndex((text) => text.split('\n')[0].trim() === 'Infrastructure');
	assert.notEqual(infrastructure, -1, `no Infrastructure page: ${labels.join(' | ')}`);
	async function goTo(selector) {
		await pages.nth(infrastructure).click();
		await page.locator(selector).first().waitFor({ timeout: 60_000 });
		return infrastructure;
	}
	const keysPage = await goTo('.tailcat-panel table');
	const access = page.locator('.tailcat-panel table td.access');
	const states = (await access.allTextContents()).map((text) => text.trim().replace(/\s+/g, ' '));
	assert.equal(states.length, 10);
	const expected = ['Allowed', 'Not accepted Not accepted while this account is banned', 'Allowed', 'Not accepted This is a guest', 'Not accepted This is a bot',
		'Not accepted This account no longer exists', 'Not accepted Not accepted while this account is switched off', 'Unknown', 'Unknown', 'Blocked Not accepted while this account is banned'];
	expected.forEach((start, index) => assert.ok(states[index].startsWith(start), `row ${index}: ${states[index]}`));
	assert.equal(await page.locator('.tailcat-panel table tbody tr button').count(), 20, 'both buttons stay on every row');

	const helperPage = await goTo('.call-helper');
	const toggle = page.locator('.call-helper [role=switch], .call-helper input[type=checkbox]').first();
	await page.locator('.call-helper [role=status]').waitFor({ state: 'detached' });
	const checked = async () => (await toggle.getAttribute('aria-checked')) === 'true' || await toggle.isChecked().catch(() => false);
	assert.equal(await checked(), true, 'on when nothing is saved');
	await page.getByText('Added with a code made by owner_fixture').waitFor();
	const unused = (await api('/nodes/pairing-tokens', { token: owner.token, body: { label: 'later', capabilities: ['media_relay'] } })).body.token;
	await toggle.click();
	await page.locator('.call-helper').getByText('Saved.', { exact: true }).waitFor();
	assert.equal(await checked(), false);
	assert.equal((await api('/nodes/join', { body: { token: unused, displayName: 'late', publicKey: 'fixture', reachability: 'outbound_only' } })).status, 400, 'the unused code is cancelled');
	assert.equal((await api('/admin/policies/call_helper_machines', { token: owner.token, method: 'GET' })).body.config.adminsMayAdd, false);

	const languages = await page.evaluate(async () => (await import('/src/lib/i18n/index.ts')).getAvailableLocales().map(({ code }) => code));
	for (const [width, height] of [[1440, 1000], [390, 844], [320, 740]]) {
		await page.setViewportSize({ width, height });
		for (const language of languages) {
			await setLanguage(page, language);
			for (const [index, selector, name] of [[keysPage, '.tailcat-panel', 'keys'], [helperPage, '.helper-panel', 'helpers']]) {
				await pages.nth(index).click();
				const panel = page.locator(selector);
				await panel.waitFor();
				await page.waitForTimeout(300);
				const wide = await page.evaluate(() => { const node = document.querySelector('.admin-content-inner'); return node.scrollWidth - node.clientWidth; });
				assert.ok(wide <= 1, `${name} at ${width}px in ${language} is ${wide}px too wide`);
				assert.ok(!/\b(tailcat|infra)\.[a-z_]+/.test(await panel.innerText()), `${name} in ${language} shows a text key`);
				await picture(panel, `${name}-${width}-${language}`);
			}
		}
	}
	// A damaged key file: said plainly, never "no keys yet".
	await page.unroute('**/api/addons/tailcat/status');
	await page.route('**/api/addons/tailcat/status', async (route) => {
		const response = await route.fetch();
		await route.fulfill({ response, json: { ...await response.json(), keys: [], keysUnreadable: true } });
	});
	await setLanguage(page, 'en');
	await pages.first().click();
	await pages.nth(keysPage).click();
	await page.locator('.tailcat-panel [role=alert]').getByText('could not be read').waitFor();
	assert.equal(await page.locator('.tailcat-panel').getByText('No member keys yet').count(), 0);
	await page.context().close();

	// ── The desktop card ───────────────────────────────────────────────────
	for (const [who, name] of [[guest, 'guest'], [holder, 'holder']]) {
		const card = await open(who, { width: 1200, height: 900 });
		await card.evaluate((key) => {
			window.__TAURI_INTERNALS__ = {
				invoke: async (command) => command === 'tailcat_status' ? { connected: false, socksPort: null, proxyPort: null } : command === 'tailcat_register_key' ? key : null,
				transformCallback: () => 0
			};
		}, 'a'.repeat(64)); // the owner's device
		if (name === 'holder') await card.route('**/api/addons/tailcat/connect', (route) => route.fulfill({ json: { enabled: true, registered: false, address: null, pipePort: 1 } }));
		await card.getByRole('button', { name: 'Settings', exact: true }).click();
		const dialog = card.getByRole('dialog', { name: 'Settings', exact: true });
		await dialog.getByRole('tab', { name: 'Privacy & security', exact: true }).click();
		const section = card.locator('section.tailcat');
		if (name === 'guest') {
			await section.getByText('Private access is for registered members').waitFor();
			assert.equal(await section.getByRole('button').count(), 0);
			assert.equal(await section.getByRole('alert').count(), 0);
		} else {
			await section.getByRole('button', { name: 'Register this device' }).click();
			await section.getByRole('alert').getByText('already registered to another account').waitFor();
		}
		await picture(section, `card-${name}`);
		await card.context().close();
	}
	console.log(`PASS: private access and call helper screens at three widths in ${languages.join(', ')}`);
} finally {
	await browser?.close();
	await vite?.close();
	await server.stop();
}
