// Spoilers in a gallery, in the real app against an empty server of its own, with made-up people:
// two pictures go up covered, the other person sees neither them nor their names until the first press,
// the second press opens one, a picture that was open to all is covered for somebody who is looking
// at the gallery, and the mark is still there after a reload, in the album and at phone width.
// Run from frontend, after a static build: node scripts/gallery-spoilers-browser-smoke.mjs
// WABI_SPOILER_SHOTS=<folder> keeps pictures of the screen there. WABI_SMOKE_BROWSER=firefox takes Firefox.
import assert from 'node:assert/strict';
import { chromium, firefox } from 'playwright';
import { emptyServer } from './disposable-server.mjs';
import { openWorkspace, waitForAppShell, WORKSPACES } from './smoke-shell.mjs';

const { origin, stop } = await emptyServer();
async function call(path, method = 'GET', body, person) {
	const response = await fetch(`${origin}/api${path}`, {
		method, headers: { 'Content-Type': 'application/json', ...(person ? { Authorization: `Bearer ${person.accessToken}` } : {}) },
		body: body ? JSON.stringify(body) : undefined
	});
	const text = await response.text();
	assert.ok(response.ok, `${method} ${path}: ${response.status} ${text}`);
	return text ? JSON.parse(text) : null;
}
const register = username => call('/auth/register', 'POST', { username, password: 'Disposable-Spoiler-2026!' });

const browser = await (process.env.WABI_SMOKE_BROWSER === 'firefox' ? firefox : chromium)
	.launch({ headless: process.env.WABI_SMOKE_HEADLESS === '1', executablePath: process.env.WABI_SMOKE_CHROMIUM_PATH });
const errors = [];
let shots = 0;
const picture = async (page, name) => {
	if (process.env.WABI_SPOILER_SHOTS) await page.screenshot({ path: `${process.env.WABI_SPOILER_SHOTS}/spoiler-${++shots}-${name}.png` });
};
/** Pictures with something to see in them: a sky, hills and a sun in other colours each time. */
async function paint(page, count) {
	return (await page.evaluate(count => Array.from({ length: count }, (_, n) => {
		const canvas = Object.assign(document.createElement('canvas'), { width: n % 3 === 1 ? 600 : 960, height: 640 });
		const pen = canvas.getContext('2d'), sky = pen.createLinearGradient(0, 0, 0, 640), hue = (n * 67 + 210) % 360;
		sky.addColorStop(0, `hsl(${hue} 60% 30%)`); sky.addColorStop(1, `hsl(${hue + 60} 75% 72%)`);
		pen.fillStyle = sky; pen.fillRect(0, 0, 960, 640);
		pen.fillStyle = '#fff3c4'; pen.beginPath(); pen.arc(180 + n * 60, 170, 56, 0, 7); pen.fill();
		for (const layer of [0, 1, 2]) {
			pen.fillStyle = `hsl(${hue + 120} 35% ${34 - layer * 10}%)`; pen.beginPath(); pen.moveTo(0, 640);
			for (let x = 0; x <= 960; x += 8) pen.lineTo(x, 380 + layer * 70 + Math.sin(x / (90 - layer * 20) + n + layer) * 46);
			pen.lineTo(960, 640); pen.fill();
		}
		return canvas.toDataURL('image/png').split(',')[1];
	}), count)).map(data => Buffer.from(data, 'base64'));
}
async function signedIn(person, viewport = { width: 1440, height: 900 }) {
	const page = await (await browser.newContext({ viewport })).newPage();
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
	return page;
}
async function openGallery(page) {
	const channels = page.locator('.mobile-bottom-nav .mnav-tab[data-nav="channels"]');
	if (await channels.isVisible()) await channels.click();
	await page.getByRole('button', { name: /\bart\b/ }).first().click();
	await page.locator('.gallery-channel').waitFor();
}
const covered = page => page.locator('.gallery-card[aria-label="Spoiler. Click to show it"]');
const shown = (page, name) => page.locator(`.gallery-card[aria-label="Open ${name}"]`);
const add = (page, files) => page.locator('.gallery-channel input[type=file]').setInputFiles(files.map(([name, buffer]) => ({ name, mimeType: 'image/png', buffer })));

const loaded = image => image.evaluate(node => node.complete || new Promise(done => { node.onload = node.onerror = done; }));

try {
	const [owner, reader] = [await register('spoiler_owner'), await register('spoiler_reader')];
	const created = await call('/channels', 'POST', { name: 'art', channel_type: 'gallery' }, owner);
	const room = created.id ?? created.channel.id;
	await call(`/channels/${room}/join`, 'POST', undefined, reader);

	const page = await signedIn(owner);
	const paintings = await paint(page, 5);
	await openGallery(page);
	await picture(page, 'empty');
	await add(page, [['lake.png', paintings[0]], ['tower.png', paintings[1]], ['harbour.png', paintings[2]]]);
	await shown(page, 'harbour.png').waitFor();

	// The other person has the gallery open while the spoilers go up.
	const other = await signedIn(reader);
	await openGallery(other);
	await shown(other, 'lake.png').waitFor();
	const choice = page.getByRole('switch', { name: 'As spoiler' });
	await page.locator('.gallery-hide').click();
	assert.equal(await choice.isChecked(), true);
	await add(page, [['ending.png', paintings[3]], ['killer.png', paintings[4]]]);
	await covered(page).nth(1).waitFor();
	assert.equal(await choice.isChecked(), false, 'the next upload is an ordinary one again');
	await covered(other).nth(1).waitFor();
	const listed = (await call(`/albums?scopeType=channel&scopeId=${room}`, 'GET', undefined, owner)).albums;
	const items = (await call(`/albums/${listed[0].id}/items`, 'GET', undefined, owner)).items;
	assert.deepEqual(items.filter(item => item.spoiler).map(item => item.attachment_name).sort(), ['ending.png', 'killer.png']);
	assert.doesNotMatch(await other.locator('.gallery-channel').evaluate(node => node.outerHTML), /ending|killer/, 'nothing on the page says what is under the cover');
	await other.mouse.move(5, 5);
	for (const image of await covered(other).locator('img').all()) await loaded(image);
	await picture(other, 'covered');

	// The first press shows it, the second opens it.
	await covered(other).first().click();
	const open = other.locator('.gallery-card').first(), viewer = other.locator('.viewer');
	assert.match(await open.getAttribute('aria-label'), /^Open (ending|killer)\.png$/);
	assert.equal(await viewer.count(), 0);
	assert.equal(await open.locator('img').evaluate(image => getComputedStyle(image).filter), 'none');
	await open.click();
	await viewer.waitFor();
	// The next one is still covered in the viewer, and shown there too by one press.
	await viewer.getByRole('button', { name: 'Next', exact: true }).click();
	const cover = viewer.getByRole('button', { name: 'Spoiler. Click to show it', exact: true });
	await cover.waitFor();
	await loaded(cover.locator('img'));
	const lidSize = await cover.boundingBox();
	assert.ok(lidSize.width > 300 && lidSize.height > 300, `a covered picture has the size of an open one: ${JSON.stringify(lidSize)}`);
	assert.doesNotMatch(await viewer.innerText(), /ending|killer/);
	await other.waitForTimeout(400);
	await picture(other, 'viewer');
	await cover.click();
	await cover.waitFor({ state: 'detached' });
	assert.match(await viewer.innerText(), /ending|killer/);
	// Somebody who neither added a picture nor runs the gallery cannot take the cover off for the others.
	await viewer.getByRole('button', { name: 'More actions', exact: true }).click();
	await other.getByRole('menuitem', { name: 'Copy link', exact: true }).waitFor();
	assert.equal(await other.getByRole('menuitem', { name: /spoiler/i }).count(), 0);
	await other.keyboard.press('Escape');
	if (await viewer.count()) await viewer.getByRole('button', { name: 'Close image viewer', exact: true }).click();

	// A picture everybody saw is covered later, also for who is looking at it now.
	await shown(page, 'lake.png').click();
	const mine = page.locator('.viewer');
	await mine.getByRole('button', { name: 'More actions', exact: true }).click();
	await page.getByRole('menuitem', { name: 'Mark as spoiler', exact: true }).waitFor();
	await picture(page, 'menu');
	await page.getByRole('menuitem', { name: 'Mark as spoiler', exact: true }).click();
	await mine.getByRole('button', { name: 'Spoiler. Click to show it', exact: true }).waitFor();
	await mine.getByRole('button', { name: 'Close image viewer', exact: true }).click();
	await shown(other, 'lake.png').waitFor({ state: 'detached' });

	// What somebody opened is covered again after a reload.
	await other.reload();
	await waitForAppShell(other);
	await openGallery(other);
	await covered(other).nth(2).waitFor();
	assert.equal(await covered(other).count(), 3);

	// The Media tab lists the same album: covered in the list and in its own viewer.
	await openWorkspace(other, { ...WORKSPACES.media, channel: 'art' });
	const rows = other.locator('.item-row');
	await rows.nth(4).waitFor();
	const hidden = rows.filter({ hasText: 'Spoiler' });
	assert.equal(await hidden.count(), 3);
	assert.doesNotMatch(await other.locator('.main-content').evaluate(node => node.outerHTML), /ending|killer|lake/);
	for (const image of await other.locator('.item-row img').all()) await loaded(image);
	await other.mouse.move(5, 5);
	await picture(other, 'album');
	await hidden.first().locator('button.item-preview').click();
	const album = other.locator('.album-viewer-modal'), lid = album.getByRole('button', { name: 'Spoiler. Click to show it', exact: true }).first();
	await loaded(lid.locator('img'));
	const size = await lid.boundingBox();
	assert.ok(size.width > 300 && size.height > 300, `a covered picture has the size of an open one: ${JSON.stringify(size)}`);
	await other.waitForTimeout(400);
	await picture(other, 'album-viewer');
	await lid.click();
	await album.locator('.album-viewer-stage > img').waitFor();
	const after = await album.locator('.album-viewer-stage > img').boundingBox();
	assert.ok(Math.abs(after.width - size.width) < 2 && Math.abs(after.height - size.height) < 2, 'nothing moves when the cover comes off');

	// The same pictures on a phone.
	const phone = await signedIn(reader, { width: 390, height: 844 });
	await openGallery(phone);
	await covered(phone).nth(2).waitFor();
	assert.ok(await phone.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'nothing sticks out on a phone');
	await loaded(phone.locator('.gallery-card img').first());
	await picture(phone, 'phone');
	await covered(phone).first().click();
	await phone.locator('.gallery-card').first().click();
	await phone.locator('.viewer').getByRole('button', { name: 'Next', exact: true }).click();
	await phone.waitForTimeout(400);
	await picture(phone, 'phone-viewer');
	assert.deepEqual(errors, []);
	console.log('gallery spoilers: all steps passed');
} finally {
	await browser.close();
	await stop();
}
