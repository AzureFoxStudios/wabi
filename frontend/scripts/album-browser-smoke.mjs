// Albums in the real app against an empty server of its own, with made-up people:
// a picture opens from the list, the album's owner changes the order by dragging, a second person
// sees that order, whoever added an item takes it out again, and "Feature" is not offered.
// Run from frontend, after a static build: node scripts/album-browser-smoke.mjs
// WABI_ALBUM_SHOTS=<folder> keeps pictures of the screen there.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { emptyServer } from './disposable-server.mjs';
import { openWorkspace, resizeWindow, waitForAppShell, WORKSPACES } from './smoke-shell.mjs';

const { origin, stop } = await emptyServer();
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

async function call(path, method = 'GET', body, person) {
	const response = await fetch(`${origin}/api${path}`, {
		method, headers: { 'Content-Type': 'application/json', ...(person ? { Authorization: `Bearer ${person.accessToken}` } : {}) },
		body: body ? JSON.stringify(body) : undefined
	});
	const text = await response.text();
	assert.ok(response.ok, `${method} ${path}: ${response.status} ${text}`);
	return text ? JSON.parse(text) : null;
}
const register = username => call('/auth/register', 'POST', { username, password: 'Disposable-Album-2026!' });
async function upload(room, person) {
	const { uploadId, uploadToken } = await call('/upload/resumable/init', 'POST', { fileName: 'made-up.png', fileSize: PNG.length, mimeType: 'image/png', channelId: room }, person);
	const chunk = await fetch(`${origin}/api/upload/resumable/chunk?uploadId=${uploadId}&offset=0`, {
		method: 'PUT', headers: { Authorization: `Bearer ${person.accessToken}`, 'x-upload-token': uploadToken }, body: PNG
	});
	assert.ok(chunk.ok, 'upload');
	return (await call('/upload/resumable/complete', 'POST', { uploadId, uploadToken }, person)).fileUrl;
}

const browser = await chromium.launch({ headless: process.env.WABI_SMOKE_HEADLESS === '1', executablePath: process.env.WABI_SMOKE_CHROMIUM_PATH });
const errors = [];
let shots = 0;
const picture = async (page, name) => {
	if (process.env.WABI_ALBUM_SHOTS) await page.screenshot({ path: `${process.env.WABI_ALBUM_SHOTS}/album-${++shots}-${name}.png` });
};
async function openAlbum(page) {
	await openWorkspace(page, { ...WORKSPACES.media, channel: 'pictures' });
	await page.locator('.item-row').nth(2).waitFor();
}
async function signedIn(person) {
	const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
	page.setDefaultTimeout(20000);
	page.on('pageerror', error => errors.push(error.message));
	await page.addInitScript(({ origin, person }) => {
		const scope = encodeURIComponent(origin);
		sessionStorage.setItem(`wabi_auth_token:${scope}`, person.accessToken);
		localStorage.setItem(`wabi_username:${scope}`, person.user.username);
		localStorage.setItem(`wabi_db_user_id:${scope}`, String(person.user.id));
		localStorage.setItem('notificationsEnabled', 'false');
	}, { origin, person });
	await page.goto(origin);
	await waitForAppShell(page);
	await openAlbum(page);
	return page;
}
const names = page => page.locator('.item-row .item-main a').allTextContents().then(found => found.map(name => name.trim()));
const byHand = page => page.locator('.item-toolbar select, select:has(option[value="manual"])').first().selectOption('manual');
async function shows(page, wanted) {
	for (let tries = 0; tries < 100 && (await names(page)).join() !== wanted.join(); tries++) await page.waitForTimeout(100);
	assert.deepEqual(await names(page), wanted);
}

try {
	const [owner, adder] = [await register('album_owner'), await register('album_adder')];
	const created = await call('/channels', 'POST', { name: 'pictures', channel_type: 'text' }, owner);
	const room = created.id ?? created.channel.id;
	await call(`/channels/${room}/join`, 'POST', undefined, adder);
	const album = (await call('/albums', 'POST', { scopeType: 'channel', scopeId: room, name: 'Holiday' }, owner)).album.id;
	const file = await upload(room, owner);
	for (const [name, person] of [['one.png', owner], ['two.png', adder], ['three.png', owner]]) {
		await call(`/albums/${album}/items`, 'POST', { attachmentUrl: file, attachmentName: name, attachmentMime: 'image/png' }, person);
	}

	const page = await signedIn(owner);
	// A picture opens from the list.
	await page.locator('.item-row').filter({ hasText: 'two.png' }).locator('button.item-preview').click();
	const viewer = page.locator('.album-viewer-modal');
	await viewer.waitFor();
	assert.match(await viewer.textContent(), /two\.png/);
	await picture(page, 'viewer');
	await page.keyboard.press('Escape');
	await viewer.waitFor({ state: 'hidden' });

	// "Feature" is offered neither in the header nor in the album's menu.
	await page.locator('.album-card').first().click({ button: 'right' });
	const menu = page.locator('.album-context-menu');
	await menu.waitFor();
	assert.ok(await menu.getByRole('button').count() >= 2);
	assert.doesNotMatch(await menu.textContent() + await page.locator('.items-header').textContent(), /feature/i);
	await page.keyboard.press('Escape');

	// Dragging changes the order, for good and for everybody.
	await byHand(page);
	await shows(page, ['one.png', 'two.png', 'three.png']);
	const row = name => page.locator('.item-row').filter({ hasText: name });
	const saved = page.waitForResponse(response => response.url().endsWith('/items/reorder'));
	await row('three.png').dragTo(row('one.png'));
	assert.equal((await saved).status(), 200);
	const order = ['three.png', 'one.png', 'two.png'];
	await shows(page, order);
	assert.ok(await page.locator('.item-row img').first().evaluate(image => image.decode().then(() => true)), 'the pictures still show');
	await picture(page, 'arranged');
	await page.reload();
	await waitForAppShell(page);
	await openAlbum(page);
	await byHand(page);
	await shows(page, order);

	const other = await signedIn(adder);
	await byHand(other);
	await shows(other, order);
	// The second person may not arrange this album: the old order comes back, with a reason.
	await other.locator('.item-row').filter({ hasText: 'two.png' }).dragTo(other.locator('.item-row').filter({ hasText: 'three.png' }));
	await other.getByRole('alert').first().waitFor();
	await shows(other, order);

	// On a phone: everything fits, and the order is shown.
	await resizeWindow(other, { width: 390, height: 844 });
	await shows(other, order);
	const wide = await other.evaluate(() => document.documentElement.scrollWidth - innerWidth);
	assert.ok(wide <= 0, `the page is ${wide} px too wide on a phone`);
	await picture(other, 'phone');
	await resizeWindow(other, { width: 1440, height: 900 });

	// Who added an item takes it out; the others stay, in their order.
	const deletes = other.locator('.item-row .item-delete-btn');
	assert.deepEqual(await deletes.evaluateAll(buttons => buttons.map(button => !button.disabled)), [false, false, true]);
	await deletes.last().click();
	const question = other.getByRole('dialog').or(other.getByRole('alertdialog')).last();
	await question.getByRole('button', { name: 'Delete', exact: true }).click();
	await shows(other, ['three.png', 'one.png']);
	assert.equal((await fetch(origin + file)).status, 200, 'the file itself stays');

	assert.deepEqual(errors, []);
	console.log('Album browser check passed.');
} finally {
	await browser.close();
	await stop();
}
