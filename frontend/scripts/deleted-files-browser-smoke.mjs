// What becomes of the files of a deleted message and of a deleted room, on the screens that say it:
// the owner's rule in Admin › Storage, the question before a message or a room is deleted, and the
// list of files after it, at desktop and phone width. It starts an empty server of its own with
// made-up accounts and pictures. WABI_SMOKE_SCREENSHOTS names a folder for pictures.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createServer } from './browser-check-setup.mjs';
import { emptyServer } from './disposable-server.mjs';
import { waitForState } from './office-state-wait.mjs';
import { resizeWindow, waitForAppShell } from './smoke-shell.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const pictures = process.env.WABI_SMOKE_SCREENSHOTS;
const PASSWORD = 'Local-fixture-only-3200!';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const server = await emptyServer();
let browser, vite;

async function api(path, { token, method = 'GET', body, headers = {} } = {}) {
	const bytes = body instanceof Uint8Array;
	const response = await fetch(`${server.origin}/api${path}`, {
		method, headers: { ...(bytes || body === undefined ? {} : { 'Content-Type': 'application/json' }), Authorization: `Bearer ${token}`, ...headers },
		body: body === undefined ? undefined : bytes ? body : JSON.stringify(body)
	});
	const answer = await response.json().catch(() => null);
	assert.ok(response.ok, `${method} ${path}: ${response.status} ${JSON.stringify(answer)}`);
	return answer;
}
async function register(username) {
	const body = await api('/auth/register', { method: 'POST', body: { username, password: PASSWORD } });
	return { id: body.user.id, name: body.user.username, token: body.accessToken };
}
async function upload(account, channelId, fileName) {
	const { uploadId, uploadToken } = await api('/upload/resumable/init', { method: 'POST', token: account.token, body: { fileName, fileSize: PNG.length, mimeType: 'image/png', channelId } });
	await api(`/upload/resumable/chunk?uploadId=${uploadId}&offset=0`, { method: 'PUT', token: account.token, headers: { 'x-upload-token': uploadToken }, body: PNG });
	return (await api('/upload/resumable/complete', { method: 'POST', token: account.token, body: { uploadId, uploadToken } })).fileUrl;
}
const answers = async (fileUrl) => (await fetch(server.origin + fileUrl)).status;

try {
	const owner = await register('owner_fixture');
	const makeRoom = async (name) => (await api('/channels', { method: 'POST', token: owner.token, body: { name, channel_type: 'text' } })).id;
	const room = await makeRoom('pictures');
	const leaving = await makeRoom('leaving');

	process.env.VITE_SOCKET_URL = server.origin;
	process.env.VITE_WABI_LOCAL_MOCK = '0';
	vite = await createServer({ root, server: { host: '127.0.0.1', port: 0, open: false } });
	await vite.listen();
	browser = await chromium.launch({ executablePath: process.env.WABI_SMOKE_CHROMIUM_PATH || undefined });
	const page = await (await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: pictures ? 2 : 1 })).newPage();
	page.setDefaultTimeout(15_000);
	page.setDefaultNavigationTimeout(90_000);
	await page.addInitScript(({ origin, account }) => {
		const scope = encodeURIComponent(origin);
		sessionStorage.setItem(`wabi_auth_token:${scope}`, account.token);
		localStorage.setItem(`wabi_username:${scope}`, account.name);
		localStorage.setItem(`wabi_db_user_id:${scope}`, String(account.id));
	}, { origin: server.origin, account: owner });
	await page.goto(`http://127.0.0.1:${vite.httpServer.address().port}`, { waitUntil: 'networkidle' });
	await waitForAppShell(page);
	const picture = async (name) => { if (pictures) await page.screenshot({ path: join(pictures, `${name}.png`), animations: 'disabled' }); };
	const storage = () => page.evaluate(async () => (await import('/src/lib/adminNavigationState.ts')).openAdminSection('storage'));
	const chat = () => page.evaluate(async () => (await import('/src/lib/layoutStore.ts')).layoutStore.setCenterPanelView('chat'));
	const openRoom = (name) => page.getByRole('button', { name: new RegExp(name) }).first().click();
	/** Post a picture as the app does; its address. */
	const post = async (channelId, fileName) => {
		const fileUrl = await upload(owner, channelId, fileName);
		await page.evaluate(async ({ channelId, fileUrl, fileName, size }) => {
			const { socket } = await import('/src/lib/socket.ts');
			let connection; socket.subscribe((value) => { connection = value; })();
			await new Promise((resolve, reject) => {
				connection.once('message-accepted', resolve);
				connection.once('message-error', (answer) => reject(new Error(JSON.stringify(answer))));
				connection.emit('message', { channelId, clientMessageId: crypto.randomUUID(), type: 'file', text: fileName, files: [{ fileUrl, fileName, fileSize: size }] });
			});
		}, { channelId, fileUrl, fileName, size: PNG.length });
		return fileUrl;
	};
	const question = page.getByRole('alertdialog').or(page.getByRole('dialog')).filter({ hasText: 'Delete this' });
	const deleteMessage = async (text, shot) => {
		await chat();
		await openRoom('pictures');
		await page.locator('.message', { hasText: text }).last().click({ button: 'right' });
		const entry = page.getByRole('menuitem', { name: /Delete message and uploads/ });
		await entry.getByText('Its files stop opening too').waitFor();
		await entry.click();
		await question.getByText('Its files (1) stop opening', { exact: false }).waitFor();
		await question.getByText('If the server’s owner turned that on, they can also be erased from the server’s disk', { exact: false }).waitFor();
		if (shot) await picture(shot);
		// The app takes the row away at once; the server closes the files and then says so. Wait for that word.
		await page.evaluate(async () => {
			const { socket } = await import('/src/lib/socket.ts');
			let connection; socket.subscribe((value) => { connection = value; })();
			window.serverDeleted = new Promise((resolve) => connection.once('message-deleted', resolve));
		});
		await question.getByRole('button', { name: 'Delete message' }).click();
		await question.waitFor({ state: 'hidden' });
		await page.evaluate(() => Promise.race([
			window.serverDeleted,
			new Promise((_, reject) => setTimeout(() => reject(new Error('the server never said the message is deleted')), 15_000))
		]));
		await page.locator('.message', { hasText: text }).first().waitFor({ state: 'detached' });
	};
	const row = (fileName) => page.locator('.storage-center article').filter({ hasText: fileName });
	const state = async (fileName) => {
		await storage();
		await page.locator('.storage-center').getByRole('button', { name: 'Refresh' }).click();
		await row(fileName).locator('.state').waitFor();
		return row(fileName).locator('.state span').evaluateAll((spans) => spans.map((span) => [span.textContent, span.classList.contains('bad')]));
	};

	// ---- Off, as every server starts -------------------------------------------------------------------
	const first = await post(room, 'before-the-rule.png');
	await storage();
	const rule = page.locator('[data-setting="erase-deleted-files"]');
	await rule.getByText('Off: the files of deleted messages stop opening and stay on this server’s disk.').waitFor();
	assert.equal(await rule.getByRole('switch').getAttribute('aria-checked'), 'false');
	await picture('rule-off');
	await deleteMessage('before-the-rule.png', 'message-question');
	assert.equal(await answers(first), 410);
	assert.deepEqual(await state('before-the-rule.png'), [['On disk', false], ['Revoked', true]]);

	// ---- Turned on: only with the password ---------------------------------------------------------------
	await rule.getByRole('switch').click();
	await rule.locator('input[type=password]').fill('not the password');
	await rule.getByRole('button', { name: 'Turn on' }).click();
	await rule.getByRole('alert').waitFor();
	assert.equal((await api('/admin/policies/erase_deleted_message_files', { token: owner.token })).config.eraseFromDisk, false);
	await rule.locator('input[type=password]').fill(PASSWORD);
	await picture('rule-password');
	await rule.getByRole('button', { name: 'Turn on' }).click();
	await rule.getByText('On: the files of deleted messages are erased from this server’s disk.').waitFor();
	await picture('rule-on');
	const second = await post(room, 'after-the-rule.png');
	await deleteMessage('after-the-rule.png');
	assert.equal(await answers(second), 410);
	assert.deepEqual(await state('after-the-rule.png'), [['Not on disk', false], ['Revoked', true]]);
	assert.deepEqual(await state('before-the-rule.png'), [['On disk', false], ['Revoked', true]], 'closed before the rule');
	await row('after-the-rule.png').scrollIntoViewIfNeeded();
	await picture('storage-not-on-disk');

	// ---- Deleting a room erases its files, except one that another room uses ------------------------------
	const alone = await post(leaving, 'only-there.png');
	const shared = await post(leaving, 'used-elsewhere.png');
	await page.evaluate(async ({ channelId, fileUrl }) => {
		const { socket } = await import('/src/lib/socket.ts');
		let connection; socket.subscribe((value) => { connection = value; })();
		await new Promise((resolve) => { connection.once('message-accepted', resolve); connection.emit('message', { channelId, clientMessageId: crypto.randomUUID(), type: 'file', text: 'a forward', files: [{ fileUrl, fileName: 'used-elsewhere.png', fileSize: 1 }] }); });
	}, { channelId: room, fileUrl: shared });
	await chat();
	await page.getByRole('button', { name: /leaving/ }).first().click({ button: 'right' });
	await page.getByRole('menuitem', { name: /delete/i }).click();
	await question.getByText('Files uploaded in what you delete are erased too, except any that something elsewhere still uses. Backups made before still have everything.', { exact: false }).waitFor();
	await picture('room-question');
	await question.getByRole('button', { name: 'Delete channel' }).click();
	await question.waitFor({ state: 'hidden' });
	await waitForState(page, async (address) => (await fetch(address)).status === 410, server.origin + alone);
	assert.equal(await answers(shared), 200);
	// Its bytes go within a minute.
	for (const until = Date.now() + 90_000; (await state('only-there.png'))[0][0] === 'On disk' && Date.now() < until;) await page.waitForTimeout(2_000);
	assert.deepEqual(await state('only-there.png'), [['Not on disk', false], ['Revoked', true]]);
	assert.deepEqual(await state('used-elsewhere.png'), [['On disk', false]]);

	// ---- A narrow phone, in each language ----------------------------------------------------------------
	await resizeWindow(page, { width: 360, height: 740 });
	for (const language of ['en', 'es', 'th']) {
		await page.evaluate(async (language) => (await import('/src/lib/i18n/index.ts')).setAppLocale(language), language);
		await storage();
		await rule.scrollIntoViewIfNeeded();
		await rule.getByRole('switch').waitFor();
		assert.equal(await rule.evaluate((element) => element.scrollWidth > element.clientWidth + 1), false, `${language}: the row fits`);
		await picture(`rule-phone-${language}`);
	}
	console.log('The files of deleted messages and rooms, and what the screens say about them, passed.');
} finally {
	await browser?.close();
	await vite?.close();
	await server.stop();
}
