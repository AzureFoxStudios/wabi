// Who may turn guest access on, whether bots fetch files by fingerprint, and what the question before
// a voice room is deleted says: as the owner and as an admin, live, at desktop and phone width.
// It starts an empty server of its own with made-up accounts. WABI_SMOKE_SCREENSHOTS names a folder.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createServer } from './browser-check-setup.mjs';
import { emptyServer } from './disposable-server.mjs';
import { openSettings, resizeWindow, waitForAppShell } from './smoke-shell.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const pictures = process.env.WABI_SMOKE_SCREENSHOTS;
const PASSWORD = 'Local-fixture-only-3200!';
const server = await emptyServer();
let browser, vite;

async function api(path, { token, method = 'GET', body } = {}) {
	const response = await fetch(`${server.origin}/api${path}`, {
		method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
		body: body === undefined ? undefined : JSON.stringify(body)
	});
	return { status: response.status, body: await response.json().catch(() => null) };
}
async function register(username) {
	const { status, body } = await api('/auth/register', { method: 'POST', body: { username, password: PASSWORD } });
	assert.equal(status, 200, `register ${username}`);
	return { id: body.user.id, name: body.user.username, token: body.accessToken };
}

try {
	const [owner, admin] = [await register('owner_fixture'), await register('admin_fixture')];
	const room = async (name, type, parentId) => (await api('/channels', { method: 'POST', token: owner.token, body: { name, channel_type: type, parentId } })).body.id;
	const studio = await room('studio', 'voice');
	const notes = await room('studio-notes', 'text', studio);
	await room('studio-links', 'text', notes);
	const lounge = await room('lounge', 'voice');
	await room('lounge-notes', 'text', lounge);

	process.env.VITE_SOCKET_URL = server.origin;
	process.env.VITE_WABI_LOCAL_MOCK = '0';
	vite = await createServer({ root, server: { host: '127.0.0.1', port: 0, open: false } });
	await vite.listen();
	browser = await chromium.launch({ executablePath: process.env.WABI_SMOKE_CHROMIUM_PATH || undefined });
	async function open(account) {
		const page = await (await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: pictures ? 2 : 1 })).newPage();
		page.setDefaultTimeout(15_000);
		page.setDefaultNavigationTimeout(90_000);
		await page.addInitScript(({ origin, account }) => {
			const scope = encodeURIComponent(origin);
			sessionStorage.setItem(`wabi_auth_token:${scope}`, account.token);
			localStorage.setItem(`wabi_username:${scope}`, account.name);
			localStorage.setItem(`wabi_db_user_id:${scope}`, String(account.id));
		}, { origin: server.origin, account });
		await page.goto(`http://127.0.0.1:${vite.httpServer.address().port}`, { waitUntil: 'networkidle' });
		await waitForAppShell(page);
		return page;
	}
	const picture = async (page, name) => { if (pictures) await page.screenshot({ path: join(pictures, `${name}.png`), animations: 'disabled' }); };
	const adminPage = (page, section) => page.evaluate(async (section) => (await import('/src/lib/adminNavigationState.ts')).openAdminSection(section), section);
	const guests = (page) => page.getByRole('switch', { name: 'Allow guest access' });
	const mayOpen = (page) => page.getByRole('switch', { name: 'Admins can turn guest access on' });

	const page = await open(owner);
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
	const second = await open(admin);

	// ---- Guests --------------------------------------------------------------------------------------
	await openSettings(page, 'Admin');
	await openSettings(second, 'Admin');
	await second.getByText('Only the server owner can turn guest access on.', { exact: false }).waitFor();
	assert.ok(await guests(second).isDisabled() && await mayOpen(second).isDisabled());
	await picture(second, 'guests-admin-locked');
	await mayOpen(page).click();
	await page.locator('[data-setting="guest-access-opening"]').getByText('Saved.', { exact: true }).waitFor();
	await second.waitForFunction(() => document.querySelector('[aria-labelledby="admin-join-guest"]')?.disabled === false);
	await guests(second).click();
	await second.getByText('Saved. It applies to the next person', { exact: false }).waitFor();
	assert.equal((await api('/admin/policies/auth_policy', { token: owner.token })).body.config.allowGuest, true);
	await mayOpen(page).click();
	await second.getByText('If you turn guests off, only the server owner can turn them back on.').first().waitFor();
	assert.ok(await guests(second).isEnabled(), 'an admin can always turn guests off');
	await guests(second).click();
	await picture(second, 'guests-admin-turning-off');
	await second.locator('.admin-join__buttons .w-btn--primary').click();
	await second.getByText('Only the server owner can turn guest access on.', { exact: false }).waitFor();
	assert.ok(await guests(second).isDisabled());
	await resizeWindow(second, { width: 320, height: 640 });
	const wide = await second.locator('.admin-join').evaluate((section) => section.scrollWidth > section.clientWidth + 1);
	assert.equal(wide, false, 'the rows fit a narrow phone');
	await mayOpen(second).scrollIntoViewIfNeeded();
	await picture(second, 'guests-admin-phone');

	// ---- Bots and fingerprints ------------------------------------------------------------------------
	await page.keyboard.press('Escape');
	await adminPage(page, 'storage');
	const bots = page.locator('[data-setting="bot-blob-downloads"]');
	const botSwitch = bots.getByRole('switch');
	await page.waitForFunction(() => document.querySelector('[data-setting="bot-blob-downloads"] [role=switch]')?.getAttribute('aria-checked') === 'true');
	await botSwitch.click();
	await bots.getByText('Saved.', { exact: true }).waitFor();
	await botSwitch.click();
	await bots.locator('input[type=password]').fill('not the password');
	await bots.getByRole('button', { name: 'Turn on' }).click();
	await bots.getByRole('alert').getByText('That password is not right', { exact: false }).waitFor();
	assert.equal((await api('/admin/policies/bot_blob_downloads', { token: owner.token })).body.config.botsMayDownload, false);
	await picture(page, 'bots-wrong-password');
	await bots.locator('input[type=password]').fill(PASSWORD);
	await bots.getByRole('button', { name: 'Turn on' }).click();
	await bots.getByText('Saved.', { exact: true }).waitFor();
	assert.equal((await api('/admin/policies/bot_blob_downloads', { token: owner.token })).body.config.botsMayDownload, true);

	// ---- Deleting a voice room: from the sidebar and from Admin › Channels ------------------------------
	const stays = 'Files uploaded in what you delete stop opening, except any that something elsewhere still uses. A copy stays in the server’s storage and backups.';
	await page.evaluate(async () => (await import('/src/lib/layoutStore.ts')).layoutStore.setCenterPanelView('chat'));
	await page.getByRole('button', { name: /studio(?!-)/ }).first().click({ button: 'right' });
	await page.getByRole('menuitem', { name: /delete/i }).click();
	const question = page.getByRole('dialog').or(page.getByRole('alertdialog')).filter({ hasText: 'Delete this voice room?' });
	await question.getByText('“studio” and the 2 rooms inside it are removed for everyone', { exact: false }).waitFor();
	await question.getByText(stays, { exact: false }).waitFor();
	assert.equal(await question.getByRole('button', { name: /keep/i }).count(), 0);
	await picture(page, 'delete-from-the-sidebar');
	await question.getByRole('button', { name: 'Delete voice room' }).click();
	await question.waitFor({ state: 'hidden' });
	const names = async () => (await api('/channels', { token: owner.token })).body.channels.map((channel) => channel.name);
	for (let tries = 0; tries < 50 && (await names()).includes('studio'); tries++) await page.waitForTimeout(100);
	assert.deepEqual((await names()).filter((name) => name.startsWith('studio')), []);

	await adminPage(page, 'channels');
	await page.locator('.cc-row').filter({ has: page.getByText('#lounge', { exact: true }) }).getByRole('button', { name: 'Edit' }).click();
	const roomSettings = page.getByRole('dialog').last();
	// Deleting is folded away under "Danger zone" until somebody opens it.
	const danger = roomSettings.locator('.cs-danger > summary');
	const remove = roomSettings.locator('.cs-danger .w-btn--danger').last();
	for (const part of await roomSettings.getByRole('tab').all()) { if (await danger.isVisible()) break; await part.click(); }
	assert.equal(await remove.isVisible(), false);
	await danger.click();
	await remove.click();
	const second_question = page.getByRole('alertdialog').filter({ hasText: 'Delete this voice room?' });
	await second_question.getByText('“lounge” and the 1 room inside it', { exact: false }).waitFor();
	await second_question.getByText(stays, { exact: false }).waitFor();
	await picture(page, 'delete-from-admin');
	console.log('Guest switch, bot downloads and deleting a voice room passed.');
} finally {
	await browser?.close();
	await vite?.close();
	await server.stop();
}
