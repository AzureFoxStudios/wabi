// Admin › Storage: the owner's two settings for file links. The switch and the lifetime save, ask for
// the password when they open files further, and say so when the settings file is damaged; an admin
// sees them and cannot change them. Desktop and phone width, in every language Wabi ships. It starts
// an empty server of its own with made-up accounts. WABI_SMOKE_SCREENSHOTS names a folder for pictures.
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createServer } from './browser-check-setup.mjs';
import { emptyServer } from './disposable-server.mjs';
import { waitForAppShell } from './smoke-shell.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const pictures = process.env.WABI_SMOKE_SCREENSHOTS;
const PASSWORD = 'Local-fixture-only-3200!';
// The file is read when a server starts, so the damaged one is a server of its own.
const damagedData = mkdtempSync(join(tmpdir(), 'wabi-damaged-links-'));
mkdirSync(join(damagedData, 'data'));
writeFileSync(join(damagedData, 'data', 'upload_links.json'), '{not json');
const [server, damaged] = [await emptyServer(), await emptyServer({ folder: damagedData })];
let browser, vite;
const done = (name) => console.log(`ok   ${name}`);

async function api(base, path, { token, method = 'GET', body } = {}) {
	const response = await fetch(`${base}/api${path}`, {
		method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body && JSON.stringify(body)
	});
	return { status: response.status, body: await response.json().catch(() => null) };
}
async function register(base, username) {
	const { status, body } = await api(base, '/auth/register', { method: 'POST', body: { username, password: PASSWORD } });
	assert.equal(status, 200, `register ${username}`);
	return { id: body.user.id, name: body.user.username, token: body.accessToken };
}
const rules = async (base, account) => (await api(base, '/admin/policies/upload_links', { token: account.token })).body.config;

try {
	const owner = await register(server.origin, 'owner_fixture');
	const admin = await register(server.origin, 'admin_fixture');
	const damagedOwner = await register(damaged.origin, 'damaged_owner');
	// Before the app is served: the first server is the one the page talks to unless told otherwise.
	process.env.VITE_WABI_LOCAL_MOCK = '0';
	delete process.env.VITE_SOCKET_URL;
	vite = await createServer({ root, server: { host: '127.0.0.1', port: 0, open: false } });
	await vite.listen();
	browser = await chromium.launch({ executablePath: process.env.WABI_SMOKE_CHROMIUM_PATH || undefined });

	async function open(base, account, viewport = { width: 1280, height: 1000 }) {
		const context = await browser.newContext({ viewport, deviceScaleFactor: 2 });
		const page = await context.newPage();
		page.on('console', (line) => { if (line.text().includes('could not be saved')) console.log(line.text()); });
		page.setDefaultTimeout(20_000);
		page.setDefaultNavigationTimeout(90_000);
		await page.addInitScript(({ base, account }) => {
			const scope = encodeURIComponent(base);
			sessionStorage.setItem('wabi.serverUrlSession', base);
			localStorage.setItem('wabi.serverUrlRemember', 'false');
			sessionStorage.setItem(`wabi_auth_token:${scope}`, account.token);
			localStorage.setItem(`wabi_username:${scope}`, account.name);
			localStorage.setItem(`wabi_db_user_id:${scope}`, String(account.id));
		}, { base, account });
		await page.goto(`http://127.0.0.1:${vite.httpServer.address().port}`, { waitUntil: 'networkidle' });
		await waitForAppShell(page);
		await page.evaluate(async () => {
			(await import('/src/lib/adminNavigationState.ts')).adminSection.set('storage');
			(await import('/src/lib/layoutStore.ts')).layoutStore.setCenterPanelView('admin');
		});
		await page.locator('.upload-links .w-srow').waitFor();
		return page;
	}
	const shot = async (page, name) => { if (pictures) await page.locator('.upload-links').screenshot({ path: join(pictures, `${name}.png`) }); };
	const box = (page) => page.locator('.upload-links');
	const plain = (page) => box(page).getByRole('switch');

	const page = await open(server.origin, owner);
	assert.equal(await plain(page).getAttribute('aria-checked'), 'true');
	await box(page).getByText('A link lasts 6 to 12 hours.').waitFor();
	await shot(page, 'links-on');

	// Off: a question first, and "cancel" changes nothing.
	await plain(page).click();
	await box(page).getByText('Desktop apps that are not updated').waitFor();
	await shot(page, 'links-turn-off');
	await box(page).getByRole('button', { name: 'Cancel' }).click();
	assert.equal(await plain(page).getAttribute('aria-checked'), 'true');
	await plain(page).click();
	await box(page).getByRole('button', { name: 'Turn plain links off' }).click();
	await box(page).getByText('Saved. Open apps').waitFor();
	assert.equal((await rules(server.origin, owner)).plainLinksWork, false);
	done('turning plain links off asks once and saves');

	// Shorter at once, longer with the password.
	const hours = box(page).getByLabel('Longest a file link lasts');
	for (const bad of ['0', '169', '2.5']) {
		await hours.fill(bad);
		await box(page).getByText('Type a whole number of hours from 1 to 168.').first().waitFor();
	}
	await hours.fill('1');
	await box(page).getByRole('button', { name: 'Save', exact: true }).click();
	await box(page).getByText('Saved. Open apps').waitFor();
	assert.equal((await rules(server.origin, owner)).linkHours, 1);
	await hours.fill('24');
	await box(page).getByRole('button', { name: 'Save', exact: true }).click();
	await box(page).getByLabel('Your password').fill('not the password');
	await box(page).getByRole('button', { name: 'Let links last longer' }).click();
	await box(page).getByText('That password is not right.').waitFor();
	assert.equal((await rules(server.origin, owner)).linkHours, 1);
	await box(page).getByLabel('Your password').fill(PASSWORD);
	await box(page).getByRole('button', { name: 'Let links last longer' }).click();
	await box(page).getByText('Saved. Open apps').waitFor();
	assert.deepEqual([(await rules(server.origin, owner)).linkHours, await hours.inputValue()], [24, '24']);
	done('a shorter life saves at once, a longer one needs the password');

	await plain(page).click();
	await box(page).getByLabel('Your password').fill(PASSWORD);
	await box(page).getByRole('button', { name: 'Turn plain links on' }).click();
	await box(page).getByText('Saved. Open apps').waitFor();
	assert.equal((await rules(server.origin, owner)).plainLinksWork, true);
	done('turning plain links on again needs the password');

	// An admin reads them.
	const stepup = await api(server.origin, '/auth/stepup', { method: 'POST', token: owner.token, body: { password: PASSWORD } });
	await page.evaluate(async ({ id, stepupToken }) => {
		const { socket } = await import('/src/lib/socket.ts');
		let now; socket.subscribe((value) => { now = value; })();
		await new Promise((resolve, reject) => {
			now.once('assign-role-success', resolve);
			now.once('assign-role-error', (answer) => reject(new Error(answer.error)));
			now.emit('assign-role', { requestId: 'admin', targetUserId: id, roleName: 'Admin', stepupToken });
		});
	}, { id: admin.id, stepupToken: stepup.body.stepupToken });
	const asAdmin = await open(server.origin, admin);
	assert.ok(await plain(asAdmin).isDisabled() || await plain(asAdmin).getAttribute('aria-disabled') === 'true');
	assert.ok(await box(asAdmin).locator('#link-hours').isDisabled());
	assert.equal(await box(asAdmin).getByRole('button', { name: 'Save' }).count(), 0);
	await box(asAdmin).getByText('Only the server owner changes this.').waitFor();
	done('an admin sees both and can change neither');

	// Damaged, and repaired from here.
	const broken = await open(damaged.origin, damagedOwner);
	await box(broken).getByRole('alert').getByText('upload_links.json cannot be read').waitFor();
	assert.equal(await plain(broken).getAttribute('aria-checked'), 'false');
	await shot(broken, 'links-damaged');
	await plain(broken).click();
	await box(broken).getByLabel('Your password').fill(PASSWORD);
	await box(broken).getByRole('button', { name: 'Turn plain links on' }).click();
	await box(broken).getByText('Saved. Open apps').waitFor();
	assert.equal(await box(broken).locator('.damage').count(), 0);
	assert.equal((await rules(damaged.origin, damagedOwner)).plainLinksWork, true);
	done('a damaged file is said in red, and the owner repairs it here');

	const phone = await open(server.origin, owner, { width: 320, height: 800 });
	for (const language of ['en', 'es', 'th']) {
		await phone.evaluate(async (code) => (await import('/src/lib/i18n/index.ts')).setAppLocale(code), language);
		await phone.waitForTimeout(200);
		await plain(phone).click();
		await box(phone).locator('.confirm').waitFor();
		const wide = await phone.evaluate(() => {
			const box = document.querySelector('.upload-links').getBoundingClientRect();
			return [...document.querySelectorAll('.upload-links *')].filter((el) => el.getBoundingClientRect().right > box.right + 1).map((el) => el.className || el.tagName);
		});
		assert.deepEqual(wide, [], `${language}: nothing sticks out at 320 px`);
		assert.ok(await phone.evaluate(() => document.documentElement.scrollWidth <= innerWidth), language);
		await shot(phone, `links-phone-${language}`);
		await box(phone).locator('.confirm button').first().click();
	}
	done('at 320 px in three languages nothing sticks out');
} catch (error) {
	console.error(error);
	for (const [index, page] of (browser?.contexts() ?? []).flatMap((context) => context.pages()).entries()) if (pictures) await page.screenshot({ path: join(pictures, `failed-setting-${index}.png`) }).catch(() => {});
	process.exitCode = 1;
} finally {
	await browser?.close();
	await vite?.close();
	await Promise.all([server.stop(), damaged.stop()]);
	rmSync(damagedData, { recursive: true, force: true });
}
process.exit(process.exitCode ?? 0);
