// Spoilers in a gallery, in the real app against an empty server of its own, with made-up people:
// two pictures go up covered, the other person sees neither them nor their names until the first press,
// the second press opens one, a picture that was open to all is covered for somebody who is looking
// at the gallery, and the mark is still there after a reload, in the album and at phone width.
// It also counts what the browser fetches: nothing of a covered picture or film, not even its small
// copy, until somebody presses, and nothing at all in a room that covers everything.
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
	.launch({ headless: process.env.WABI_SMOKE_HEADLESS === '1', executablePath: process.env.WABI_SMOKE_BROWSER === 'firefox' ? undefined : process.env.WABI_SMOKE_CHROMIUM_PATH });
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
		// Grain, as in a photo: a file this large gets a small copy.
		const grain = pen.getImageData(0, 0, canvas.width, 640);
		for (let at = 0, seed = n + 1; at < grain.data.length; at++) if (at % 4 < 3) { seed = (seed * 16807) % 2147483647; grain.data[at] += seed % 9 - 4; }
		pen.putImageData(grain, 0, 0);
		return canvas.toDataURL('image/png').split(',')[1];
	}), count)).map(data => Buffer.from(data, 'base64'));
}
/** Half a second of a moving square. */
async function film(page) {
	return Buffer.from(await page.evaluate(async () => {
		const canvas = Object.assign(document.createElement('canvas'), { width: 320, height: 200 }), pen = canvas.getContext('2d');
		const recorder = new MediaRecorder(canvas.captureStream(25)), parts = [];
		recorder.ondataavailable = event => parts.push(event.data);
		const ended = new Promise(done => { recorder.onstop = done; });
		recorder.start();
		for (let step = 0; step < 14; step++) { pen.fillStyle = '#274'; pen.fillRect(0, 0, 320, 200); pen.fillStyle = '#fc6'; pen.fillRect(step * 20, 70, 60, 60); await new Promise(done => setTimeout(done, 40)); }
		recorder.stop(); await ended;
		return [...new Uint8Array(await new Blob(parts).arrayBuffer())];
	}));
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
async function openGallery(page, name = 'art') {
	const channels = page.locator('.mobile-bottom-nav .mnav-tab[data-nav="channels"]');
	if (await channels.isVisible()) await channels.click();
	await page.getByRole('button', { name: new RegExp(`\\b${name}\\b`) }).first().click();
	await page.locator('.gallery-channel').waitFor();
}
const covered = page => page.locator('.gallery-card[aria-label="Spoiler. Click to show it"]');
const shown = (page, name) => page.locator(`.gallery-card[aria-label="Open ${name}"]`);
const TYPES = { png: 'image/png', pdf: 'application/pdf', glb: 'model/gltf-binary', webm: 'video/webm' };
const add = (page, files) => page.locator('.gallery-channel input[type=file]').setInputFiles(files.map(([name, buffer]) => ({ name, mimeType: TYPES[name.split('.').pop()], buffer })));

/** Every file this person's browser asks for, by anybody in it: a page, a worker, a film's next piece. */
function listen(page) {
	const asked = [];
	page.context().on('request', request => { const url = new URL(request.url()); if (url.pathname.startsWith('/uploads/')) asked.push(url.pathname + (url.searchParams.get('size') === 'small' ? ' small' : '')); });
	return asked;
}
/** What was fetched of these files. Each is brought into view first: one further down would wait for that anyway. */
async function fetchedOf(page, asked, files, places) {
	for (const place of await page.locator(places).all()) await place.scrollIntoViewIfNeeded();
	await page.waitForTimeout(900);
	return [...new Set(asked.filter(one => files.some(file => one.startsWith(file))))].sort();
}
/** The address of each file in a room's gallery, by its name. */
async function filesOf(room, person) {
	const found = {};
	for (const album of (await call(`/albums?scopeType=channel&scopeId=${room}`, 'GET', undefined, person)).albums)
		for (const item of (await call(`/albums/${album.id}/items`, 'GET', undefined, person)).items) found[item.attachment_name] = new URL(item.attachment_url, origin).pathname;
	return found;
}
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
	const other = await signedIn(reader), asked = listen(other);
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
	const files = await filesOf(room, reader), secret = [files['ending.png'], files['killer.png']];
	assert.ok((await fetchedOf(other, asked, [files['lake.png']], '.gallery-card')).some(one => one.endsWith(' small')), 'an open picture is fetched, its small copy first');
	assert.deepEqual(await fetchedOf(other, asked, secret, '.gallery-card'), [], 'the covered ones are not');
	assert.equal(await covered(other).locator('img, video').count(), 0);
	await picture(other, 'covered');

	// The first press shows it, the second opens it.
	await covered(other).first().click();
	const open = other.locator('.gallery-card').first(), viewer = other.locator('.viewer');
	assert.match(await open.getAttribute('aria-label'), /^Open (ending|killer)\.png$/);
	assert.equal(await viewer.count(), 0);
	await loaded(open.locator('img'));
	const pressed = files[(await open.getAttribute('aria-label')).slice(5)], still = secret.find(file => file !== pressed);
	assert.deepEqual(await fetchedOf(other, asked, secret, '.gallery-card'), [`${pressed} small`], 'the press fetches the small copy of this one');
	await open.click();
	await viewer.waitFor();
	// The next one is still covered in the viewer, and shown there too by one press.
	await viewer.getByRole('button', { name: 'Next', exact: true }).click();
	const cover = viewer.getByRole('button', { name: 'Spoiler. Click to show it', exact: true });
	await cover.waitFor();
	assert.deepEqual(await fetchedOf(other, asked, [still], '.viewer'), [], 'the next one is not fetched ahead');
	const lidSize = await cover.boundingBox();
	assert.ok(lidSize.width > 300 && lidSize.height > 300, `the cover in the viewer is a large one: ${JSON.stringify(lidSize)}`);
	assert.doesNotMatch(await viewer.innerText(), /ending|killer/);
	await other.waitForTimeout(400);
	await picture(other, 'viewer');
	await cover.click();
	await cover.waitFor({ state: 'detached' });
	assert.match(await viewer.innerText(), /ending|killer/);
	assert.ok((await fetchedOf(other, asked, [still], '.viewer')).length > 0, 'the press fetches it');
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
	asked.length = 0;
	const three = [...secret, files['lake.png']];
	await other.reload();
	await waitForAppShell(other);
	await openGallery(other);
	await covered(other).nth(2).waitFor();
	assert.equal(await covered(other).count(), 3);
	assert.deepEqual(await fetchedOf(other, asked, three, '.gallery-card'), []);

	// The Media tab lists the same album: covered in the list and in its own viewer.
	await openWorkspace(other, { ...WORKSPACES.media, channel: 'art' });
	const rows = other.locator('.item-row');
	await rows.nth(4).waitFor();
	const hidden = rows.filter({ hasText: 'Spoiler' });
	assert.equal(await hidden.count(), 3);
	assert.doesNotMatch(await other.locator('.main-content').evaluate(node => node.outerHTML), /ending|killer|lake/);
	assert.deepEqual(await fetchedOf(other, asked, three, '.item-row, .album-card-preview'), [], 'the album fetches none either, its cover included');
	assert.ok((await fetchedOf(other, asked, [files['tower.png']], '.item-row')).length > 0);
	await other.mouse.move(5, 5);
	await picture(other, 'album');
	await hidden.first().locator('button.item-preview').click();
	const album = other.locator('.viewer'), lid = album.getByRole('button', { name: 'Spoiler. Click to show it', exact: true }).first();
	assert.deepEqual(await fetchedOf(other, asked, three, '.viewer, .viewer .thumb'), [], 'nor do its viewer and the strip below');
	const size = await lid.boundingBox();
	assert.ok(size.width > 300 && size.height > 300, `the cover in the viewer is a large one: ${JSON.stringify(size)}`);
	await other.waitForTimeout(400);
	await picture(other, 'album-viewer');
	await lid.click();
	await album.locator('.stand img').waitFor();
	assert.equal(new Set((await fetchedOf(other, asked, three, '.viewer')).map(one => one.split(' ')[0])).size, 1, 'one press, one picture');
	await other.keyboard.press('Escape');
	await album.waitFor({ state: 'hidden' });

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
	// A document, a model and a clip: no name on the tile or in the list, and something to press everywhere.
	const more = await call('/channels', 'POST', { name: 'files', channel_type: 'gallery' }, owner);
	await call(`/channels/${more.id ?? more.channel.id}/join`, 'POST', undefined, reader);
	await openGallery(page, 'files');
	await page.locator('.gallery-hide').click();
	await add(page, [['verdict.pdf', Buffer.from('%PDF-1.4 made up')], ['weapon.glb', Buffer.from('glTF made up')], ['chase.webm', await film(page)], ['broken.png', Buffer.from('no picture at all')]]);
	await covered(page).nth(3).waitFor();
	asked.length = 0;
	await openGallery(other, 'files');
	await covered(other).nth(3).waitFor();
	const kinds = Object.values(await filesOf(more.id ?? more.channel.id, reader));
	assert.equal(kinds.length, 4);
	assert.deepEqual(await fetchedOf(other, asked, kinds, '.gallery-card'), [], 'a film, a model and a document wait for the press too');
	const names = /verdict|weapon|chase|broken/;
	assert.doesNotMatch(await other.locator('.gallery-channel').evaluate(node => node.outerHTML), names);
	await other.waitForTimeout(400);
	await picture(other, 'other-kinds');
	await openWorkspace(other, { ...WORKSPACES.media, channel: 'files' });
	await rows.nth(3).waitFor();
	assert.equal(await rows.filter({ hasText: 'Spoiler' }).count(), 4);
	assert.doesNotMatch(await other.locator('.main-content').evaluate(node => node.outerHTML), names);
	await picture(other, 'other-kinds-album');
	for (let step = 0; step < 4; step++) await rows.filter({ hasText: 'Spoiler' }).first().getByRole('button', { name: 'Spoiler', exact: true }).click();
	assert.equal(await rows.filter({ hasText: 'Spoiler' }).count(), 0);
	assert.match((await rows.allTextContents()).join(), /verdict\.pdf/);
	// In the gallery's viewer the clip and the file that is no picture have a cover one can press.
	await other.reload();
	await waitForAppShell(other);
	await openGallery(other, 'files');
	const tile = other.locator('.gallery-card');
	await covered(other).nth(3).waitFor();
	for (const at of [0, 1, 2, 3]) await tile.nth(at).click();
	const at = await tile.evaluateAll(list => ['chase.webm', 'broken.png'].map(name => list.findIndex(card => card.getAttribute('aria-label') === `Open ${name}`)));
	assert.ok(at.every(index => index >= 0), 'one press shows each of them');
	await other.reload();
	await waitForAppShell(other);
	await openGallery(other, 'files');
	await covered(other).nth(3).waitFor();
	for (const index of at) {
		await tile.nth(index).click();
		await tile.nth(index).click();
		await viewer.waitFor();
		await viewer.getByRole('button', { name: 'Close image viewer', exact: true }).click();
		await viewer.waitFor({ state: 'hidden' });
	}

	// A room that covers everything, opened by its address: the page must not fetch before it knows that.
	const whole = await call('/channels', 'POST', { name: 'vault', channel_type: 'gallery', force_spoiler: true }, owner), vault = whole.id ?? whole.channel.id;
	await call(`/channels/${vault}/join`, 'POST', undefined, reader);
	await openGallery(page, 'vault');
	await add(page, [['plain.png', paintings[0]], ['clip.webm', await film(page)]]);
	await covered(page).nth(1).waitFor();
	const all = Object.values(await filesOf(vault, reader));
	assert.equal(all.length, 2);
	await openGallery(other, 'vault');
	await covered(other).nth(1).waitFor();
	asked.length = 0;
	await other.reload();
	await waitForAppShell(other);
	await openGallery(other, 'vault');
	await covered(other).nth(1).waitFor();
	assert.deepEqual(await fetchedOf(other, asked, all, '.gallery-card'), [], 'nothing of a covered room is fetched, a reload included');
	await picture(other, 'covered-room');
	await covered(other).first().click();
	assert.equal(new Set((await fetchedOf(other, asked, all, '.gallery-card')).map(one => one.split(' ')[0])).size, 1, 'one press, one picture');

	assert.deepEqual(errors, []);
	console.log('gallery spoilers: all steps passed');
} finally {
	await browser.close();
	await stop();
}
