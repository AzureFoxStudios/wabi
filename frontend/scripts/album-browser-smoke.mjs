// Albums in the real app against an empty server of its own, with made-up people:
// a picture opens from the list, the album's owner changes the order by dragging, a second person
// sees that order, whoever added an item takes it out again, and "Feature" is not offered.
// Run from frontend, after a static build: node scripts/album-browser-smoke.mjs
// WABI_ALBUM_SHOTS=<folder> keeps pictures of the screen there.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { emptyServer } from './disposable-server.mjs';
import { openRoom, openWorkspace, resizeWindow, waitForAppShell, WORKSPACES } from './smoke-shell.mjs';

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
	await openRoom(page, 'pictures');
	await openWorkspace(page, WORKSPACES.media);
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
async function byHand(page) {
	await page.getByRole('button', { name: /^Sort items: / }).click();
	await page.getByRole('menuitemradio', { name: 'Manual order' }).click();
}
async function shows(page, wanted) {
	let found;
	for (let tries = 0; tries < 100 && (found = await names(page)).join() !== wanted.join(); tries++) await page.waitForTimeout(100);
	assert.deepEqual(found, wanted);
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
	assert.ok(await menu.getByRole('menuitem').count() >= 2);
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

	// A second drag while the first is on its way is saved too. A window without the focus cannot drag.
	await page.bringToFront();
	await page.route('**/items/reorder', async route => { await page.waitForTimeout(1500); await route.continue(); });
	const readAgain = page.waitForResponse(response => response.request().method() === 'GET' && response.url().includes(`/albums/${album}/items?`));
	let answers = 0;
	page.on('response', response => { if (response.url().endsWith('/items/reorder')) answers++; });
	await row('two.png').dragTo(row('three.png'));
	await row('one.png').dragTo(row('two.png'));
	await shows(page, ['one.png', 'two.png', 'three.png']);
	for (let tries = 0; tries < 80 && answers < 2; tries++) await page.waitForTimeout(100);
	assert.equal(answers, 2);
	await shows(page, ['one.png', 'two.png', 'three.png']);
	const kept = await call(`/albums/${album}/items`, 'GET', undefined, owner);
	assert.deepEqual(kept.items.map(item => item.attachment_name), ['one.png', 'two.png', 'three.png']);
	await page.unroute('**/items/reorder');
	await readAgain;
	// The album changed meanwhile: the reason is shown and the list is the real one. The page reads
	// the album after saving and every 20 seconds, so until its next save it is given the album as it was.
	let asItWas = true;
	page.on('request', request => { if (request.url().endsWith('/items/reorder')) asItWas = false; });
	await page.route(url => url.pathname.endsWith(`/albums/${album}/items`), route => asItWas ? route.fulfill({ json: kept }) : route.continue());
	const extra = (await call(`/albums/${album}/items`, 'POST', { attachmentUrl: file, attachmentName: 'four.png', attachmentMime: 'image/png' }, adder)).item.id;
	await row('three.png').dragTo(row('one.png'));
	await page.getByRole('alert').filter({ hasText: 'The order was not saved' }).waitFor();
	await shows(page, ['one.png', 'two.png', 'three.png', 'four.png']);
	await call(`/albums/${album}/items/${extra}`, 'DELETE', undefined, adder);
	await page.reload();
	await waitForAppShell(page);
	await openAlbum(page);
	await byHand(page);
	await row('three.png').dragTo(row('one.png'));
	await shows(page, order);
	await other.reload();
	await waitForAppShell(other);
	await openAlbum(other);
	await byHand(other);
	await shows(other, order);

	// On a phone: everything fits, and the order is shown.
	await resizeWindow(other, { width: 390, height: 844 });
	await shows(other, order);
	const wide = await other.evaluate(() => document.documentElement.scrollWidth - innerWidth);
	assert.ok(wide <= 0, `the page is ${wide} px too wide on a phone`);
	await picture(other, 'phone');
	await resizeWindow(other, { width: 1440, height: 900 });

	await other.bringToFront();
	// Who added an item takes it out; the others stay, in their order.
	const deletes = other.locator('.item-row').getByRole('button', { name: 'Delete', exact: true });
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
