// Albums while somebody goes from one to the next and from room to room, on a slow line and with the keyboard,
// in the real app against an empty server of its own, with made-up people: what is shown, sent, typed and said
// belongs to the album and the room it was meant for, what did not load says so, and a page at rest is quiet.
// Run from frontend, after a static build: node scripts/album-switch-browser-smoke.mjs
// WABI_SMOKE_SCREENSHOTS=<folder> keeps pictures of the screen there.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright';
import { pictureRooms } from './picture-rooms.mjs';
import { openWorkspace, WORKSPACES } from './smoke-shell.mjs';

const app = await pictureRooms(chromium, 'album-switch');
const { errors, call, upload, register, room, paint, device, open, openRoom, picture, tooSmall, step } = app;
const tab = (page) => page.locator('.media-albums-tab');
const albums = (page) => tab(page).locator('.album-name').allTextContents();
const card = (page, name) => tab(page).locator('.album-card').filter({ has: page.getByRole('button', { name, exact: true }) });
const row = (page, name) => tab(page).locator('.item-row').filter({ hasText: name });
const names = (page) => tab(page).locator('.item-row .item-main a').allTextContents().then((all) => all.map((name) => name.trim()));
const newName = (page) => page.getByLabel('New album name');
const caption = (page) => page.getByLabel('Caption for uploaded file (optional)');
const waiting = (page) => tab(page).locator('.upload-local-copy span');
const viewer = (page) => page.locator('.viewer');
const question = (page) => page.getByRole('alertdialog');
const said = (page, text) => page.locator('.w-toast__msg', { hasText: text }).waitFor();
const notice = (page, title) => tab(page).locator('.w-notice', { hasText: title });
const until = async (what, ask) => { for (const end = Date.now() + 20_000; !(await ask()); await new Promise((done) => setTimeout(done, 100))) assert.ok(Date.now() < end, what); };
const shows = (page, wanted) => until(`the items are ${wanted}`, async () => (await names(page)).join() === wanted.join());
/** The album without the picture that opens with it. */
async function choose(page, name) {
	await card(page, name).click({ button: 'right' });
	await page.getByRole('menuitem', { name: 'Open album', exact: true }).click();
	await tab(page).locator('.items-header-title strong', { hasText: name }).waitFor();
}
/** Holds requests like this back until the returned function is called. */
async function hold(page, path, method = 'GET') {
	let go;
	const free = new Promise((done) => (go = done)), where = (url) => url.pathname === path;
	const held = async (route) => {
		if (route.request().method() !== method) return route.fallback();
		await free;
		await route.continue().catch(() => {}); // the page may have given up on it
	};
	await page.route(where, held);
	return async () => { go(); await page.unroute(where, held); };
}
/** What is chosen in the picker that `press` opens. */
async function pick(page, press, name, buffer) {
	const picker = page.waitForEvent('filechooser');
	await press();
	await (await picker).setFiles({ name, mimeType: 'image/png', buffer });
}
/** Whether the file picker opens while `press` is done. */
async function opensPicker(page, press, within = 1000) {
	const picker = page.waitForEvent('filechooser', { timeout: within }).then(() => true, () => false);
	await press();
	return picker;
}

/** The three dots of an item lie on nothing else, and beside its name. */
const dotsStandWell = async (page) => assert.deepEqual(await tab(page).evaluate((all) => [...all.querySelectorAll('.item-row')].flatMap((item) => {
	const box = (what) => item.querySelector(what).getBoundingClientRect(), dots = box('.item-more');
	const over = ['.item-preview', '.item-main', '.item-meta'].filter((what) => { const at = box(what); return Math.min(at.right, dots.right) - Math.max(at.left, dots.left) > 1 && Math.min(at.bottom, dots.bottom) - Math.max(at.top, dots.top) > 1; });
	const name = box('.item-main :is(a, .item-hidden)'), level = (dots.top + dots.bottom) / 2;
	return [...over.map((what) => `they lie over ${what}`), ...(level < name.top - 2 || level > box('.item-main').bottom + 2 ? ['they are not beside the name'] : [])];
})), []);

try {
	const [mira, jonas] = [await register('mira'), await register('jonas')];
	const harbour = await room('harbour', 'text', mira, jonas), meadow = await room('meadow', 'text', mira, jonas);
	const pictures = await paint(7);
	const hang = async (inRoom, album, name, person = mira, more = {}) => (await call(`/albums/${album}/items`, 'POST', { attachmentUrl: await upload(inRoom, person, pictures[Number(/\d+/.exec(name)?.[0] ?? 0)], name), attachmentName: name, attachmentMime: 'image/png', ...more }, person)).item.id;
	const album = async (inRoom, name, ...files) => {
		const { id } = (await call('/albums', 'POST', { scopeType: 'channel', scopeId: inRoom, name }, mira)).album;
		for (const file of files) await hang(inRoom, id, file);
		return id;
	};
	const albumsOf = async (id) => (await call(`/albums?scopeType=channel&scopeId=${id}`, 'GET', undefined, mira)).albums;
	const inAlbum = async (id) => (await call(`/albums/${id}/items`, 'GET', undefined, mira)).items;
	const has = async (id, name) => (await inAlbum(id)).filter((item) => item.attachment_name === name).length;
	const flowers = await album(meadow, 'Flowers', 'flower-1.png', 'flower-2.png');
	const boats = await album(harbour, 'Boats', 'boat-1.png', 'boat-2.png', 'boat-3.png');
	const nets = await album(harbour, 'Nets', 'net-4.png');

	const mine = await device(mira, { viewport: { width: 1600, height: 900 } }), page = await open(mine);
	await openRoom(page, 'harbour');
	// Beside the chat, so another room is one press away.
	await page.getByRole('button', { name: 'Add panels' }).click();
	await page.getByRole('button', { name: 'Add Media to the rail' }).click();
	await page.locator('.stub[data-panel-id="media"]').click();
	await shows(page, ['net-4.png']);
	await picture(page, 'beside-chat');

	await step('an album shows its own pictures and its own count, also while they are on the way', async () => {
		assert.deepEqual(await albums(page), ['Nets', 'Boats']);
		const ropes = await album(harbour, 'Ropes', 'rope-5.png');
		await card(page, 'Ropes').waitFor(); // somebody else made it: it is there without a reload
		await choose(page, 'Boats');
		await shows(page, ['boat-3.png', 'boat-2.png', 'boat-1.png']);
		let go = await hold(page, `/api/albums/${ropes}/items`);
		await choose(page, 'Ropes');
		assert.match(await tab(page).locator('.items-header-title span').textContent(), /^\s*1 item\s*$/);
		await tab(page).getByRole('progressbar', { name: 'Loading items...' }).waitFor();
		assert.equal(await tab(page).locator('.item-row').count(), 0);
		await go();
		await shows(page, ['rope-5.png']);
		// Two quick presses: the late answer about the first album changes nothing.
		go = await hold(page, `/api/albums/${boats}/items`);
		await choose(page, 'Boats');
		await choose(page, 'Ropes');
		await go();
		await page.waitForTimeout(600);
		assert.deepEqual(await names(page), ['rope-5.png']);
	});

	await step('a quick switch shows the albums of the room one is in', async () => {
		const go = await hold(page, '/api/albums');
		for (const name of ['meadow', 'harbour', 'meadow']) await openRoom(page, name);
		await tab(page).getByRole('progressbar', { name: 'Loading albums…' }).waitFor();
		assert.deepEqual(await albums(page), []);
		await go();
		await shows(page, ['flower-2.png', 'flower-1.png']);
		await page.waitForTimeout(600);
		assert.deepEqual(await albums(page), ['Flowers']);
		await openRoom(page, 'harbour');
		await shows(page, ['rope-5.png']);
	});

	await step('an old answer does not take a cover off again', async () => {
		const secret = await album(harbour, 'Secrets', 'secret-6.png');
		await card(page, 'Secrets').waitFor();
		// Its items are asked for before somebody covers the picture, and that answer comes long after.
		let go;
		const free = new Promise((done) => (go = done)), where = (url) => url.pathname === `/api/albums/${secret}/items`;
		let first = true;
		await page.route(where, async (route) => {
			if (!first || route.request().method() !== 'GET') return route.fallback();
			first = false;
			const old = await route.fetch();
			await free;
			await route.fulfill({ response: old }).catch(() => {});
		});
		await choose(page, 'Secrets');
		await until('it was asked', async () => !first);
		await choose(page, 'Ropes');
		await page.waitForTimeout(300);
		await call(`/albums/${secret}/items/${(await inAlbum(secret))[0].id}/spoiler`, 'PUT', { spoiler: true }, mira);
		await card(page, 'Secrets').locator('.cover--on').waitFor();
		go();
		await page.waitForTimeout(800);
		assert.equal(await card(page, 'Secrets').locator('.cover--on').count(), 1);
		await page.unroute(where);
		await call(`/albums/${secret}`, 'DELETE', undefined, mira);
		await card(page, 'Secrets').waitFor({ state: 'detached' });
	});

	await step('what did not load says so instead of "nothing here", and Retry gets it', async () => {
		const knots = await album(harbour, 'Knots', 'knot-6.png');
		await card(page, 'Knots').waitFor();
		const broken = (route) => (route.request().method() === 'GET' ? route.fulfill({ status: 500, json: { error: 'disk is on fire' } }) : route.fallback());
		await page.route(`**/api/albums/${knots}/items*`, broken);
		await choose(page, 'Knots');
		await notice(page, "This album didn't load.").waitFor();
		assert.equal(await tab(page).getByText('No items in this album yet.').count(), 0);
		assert.equal(await page.getByText('disk is on fire').count(), 0);
		await picture(page, 'items-not-loaded');
		await page.unroute(`**/api/albums/${knots}/items*`, broken);
		await notice(page, "This album didn't load.").getByRole('button', { name: 'Retry', exact: true }).click();
		await shows(page, ['knot-6.png']);

		await page.route('**/api/albums?*', broken);
		await openRoom(page, 'meadow');
		await notice(page, "The albums didn't load.").waitFor();
		assert.equal(await tab(page).getByText('No albums in this channel yet').count(), 0);
		await picture(page, 'albums-not-loaded');
		await page.unroute('**/api/albums?*', broken);
		await notice(page, "The albums didn't load.").getByRole('button', { name: 'Retry', exact: true }).click();
		await shows(page, ['flower-2.png', 'flower-1.png']);
		await call(`/albums/${knots}`, 'DELETE', undefined, mira);
		await openRoom(page, 'harbour');
		await shows(page, ['rope-5.png']);
	});

	await step('a new album is made and announced in its own room, whichever one is open by then', async () => {
		const go = await hold(page, '/api/albums', 'POST');
		await newName(page).fill('Sails');
		await newName(page).press('Enter');
		await openRoom(page, 'meadow');
		await newName(page).fill('Bees');
		await go();
		await until('the album is in its room', async () => (await albumsOf(harbour)).some((one) => one.name === 'Sails'));
		const written = async (id) => (await call(`/messages/${id}`, 'GET', undefined, mira)).messages.filter((message) => JSON.stringify(message).includes('Sails')).length;
		await until('its room hears of it', async () => (await written(harbour)) === 1);
		await page.waitForTimeout(600);
		assert.equal(await written(meadow), 0);
		assert.deepEqual([await albums(page), await newName(page).inputValue()], [['Flowers'], 'Bees'], 'the other room keeps its albums, and what is typed in it');
		await openRoom(page, 'harbour');
		await card(page, 'Sails').waitFor();
		assert.equal(await newName(page).inputValue(), '');
	});

	await step('a file goes into the album it was chosen for, wherever one looks meanwhile', async () => {
		const add = (name) => pick(page, () => card(page, 'Nets').getByRole('button', { name: 'Add file to Nets', exact: true }).click(), name, pictures[5]);
		let go = await hold(page, '/api/upload/resumable/complete', 'POST');
		await add('late-1.png');
		await choose(page, 'Boats');
		await card(page, 'Nets').getByText('Uploading', { exact: true }).waitFor();
		assert.equal(await card(page, 'Boats').getByText('Uploading', { exact: true }).count(), 0);
		await picture(page, 'uploading');
		await go();
		await said(page, 'Added "late-1.png" to "Nets".');
		assert.deepEqual([await has(nets, 'late-1.png'), await has(boats, 'late-1.png')], [1, 0]);
		assert.equal(await tab(page).locator('.items-header-title strong').textContent(), 'Boats');

		go = await hold(page, '/api/upload/resumable/complete', 'POST');
		await add('late-2.png');
		await openRoom(page, 'meadow');
		await shows(page, ['flower-2.png', 'flower-1.png']);
		await go();
		await said(page, 'Added "late-2.png" to "Nets".');
		assert.deepEqual([await has(nets, 'late-2.png'), await has(flowers, 'late-2.png')], [1, 0]);
		assert.deepEqual(await names(page), ['flower-2.png', 'flower-1.png']);
		await openRoom(page, 'harbour');
		await card(page, 'Nets').getByText('3 items', { exact: true }).waitFor();
	});

	await step('what somebody chose and typed waits in its room, and another file leaves it alone', async () => {
		await choose(page, 'Nets');
		await pick(page, () => tab(page).locator('.upload-local-pick').click(), 'waiting.png', pictures[6]);
		await caption(page).fill('Mended in spring');
		await newName(page).fill('Anchors');
		await openRoom(page, 'meadow');
		await shows(page, ['flower-2.png', 'flower-1.png']);
		assert.deepEqual([await waiting(page).textContent(), await caption(page).inputValue(), await newName(page).inputValue()], ['Pick an image, video, or file to add.', '', 'Bees']);
		await openRoom(page, 'harbour');
		await choose(page, 'Nets');
		assert.match(await waiting(page).textContent(), /^waiting\.png · /);
		assert.deepEqual([await caption(page).inputValue(), await newName(page).inputValue()], ['Mended in spring', 'Anchors']);
		await picture(page, 'waiting');

		// The albums page itself can close meanwhile.
		await page.locator('.stub[data-panel-id="media"]').click();
		await tab(page).waitFor({ state: 'detached' });
		await page.locator('.stub[data-panel-id="media"]').click();
		await choose(page, 'Nets');
		assert.match(await waiting(page).textContent(), /^waiting\.png · /);
		assert.deepEqual([await caption(page).inputValue(), await newName(page).inputValue()], ['Mended in spring', 'Anchors']);

		await pick(page, () => tab(page).getByRole('button', { name: 'Add file to album', exact: true }).last().click(), 'straight.png', pictures[2]);
		await said(page, 'Added "straight.png" to "Nets".');
		assert.match(await waiting(page).textContent(), /^waiting\.png · /);
		assert.equal(await caption(page).inputValue(), 'Mended in spring');
		await tab(page).getByRole('button', { name: 'Upload to album', exact: true }).focus();
		assert.equal(await opensPicker(page, () => page.keyboard.press('Enter')), false, 'Enter on Upload sends, and asks for no other file');
		await said(page, 'Added "waiting.png" to "Nets".');
		assert.deepEqual([await waiting(page).textContent(), await caption(page).inputValue()], ['Pick an image, video, or file to add.', '']);
		const said2 = Object.fromEntries((await inAlbum(nets)).map((item) => [item.attachment_name, item.caption ?? '']));
		assert.deepEqual([said2['waiting.png'], said2['straight.png']], ['Mended in spring', '']);
		await newName(page).fill('');
	});

	const media = page.locator('.stub[data-panel-id="media"]');
	/** The panel closes and opens again. */
	const again = async () => {
		await media.click();
		await tab(page).waitFor({ state: 'detached' });
		await media.click();
		await newName(page).waitFor();
	};

	await step('what is on its way when the page closes takes its words along, and brings them back if it fails', async () => {
		const sails = (await albumsOf(harbour)).find((one) => one.name === 'Sails').id;
		const onItsWay = card(page, 'Sails').getByText('Uploading', { exact: true });
		await choose(page, 'Sails');
		await caption(page).fill('Once only');
		let go = await hold(page, '/api/upload/resumable/complete', 'POST');
		await pick(page, () => tab(page).getByRole('button', { name: 'Add file to album', exact: true }).last().click(), 'along.png', pictures[2]);
		await onItsWay.waitFor();
		await again();
		await choose(page, 'Sails');
		await onItsWay.waitFor();
		assert.equal(await caption(page).inputValue(), '');
		await go();
		await said(page, 'Added "along.png" to "Sails".');
		assert.equal(await caption(page).inputValue(), '');
		assert.equal((await inAlbum(sails))[0].caption, 'Once only');

		let sent = 0, fail;
		const count = (request) => { if (request.url().endsWith('/upload/resumable/init')) sent += 1; };
		page.on('request', count);
		const until500 = new Promise((done) => (fail = done)), where = `**/api/albums/${sails}/items`;
		const broken = async (route) => { if (route.request().method() !== 'POST') return route.fallback(); await until500; await route.fulfill({ status: 500, json: { error: 'disk is on fire' } }); };
		await page.route(where, broken);
		await pick(page, () => tab(page).locator('.upload-local-pick').click(), 'comes-back.png', pictures[3]);
		await caption(page).fill('Kept with its file');
		await tab(page).getByRole('button', { name: 'Upload to album', exact: true }).click();
		await onItsWay.waitFor();
		await again();
		await choose(page, 'Sails');
		assert.deepEqual([await waiting(page).textContent(), await caption(page).inputValue()], ['Pick an image, video, or file to add.', '']);
		fail();
		const missed = tab(page).locator('.album-missed');
		await missed.getByText('comes-back.png (Sails)', { exact: true }).waitFor();
		await again(); // and what waits for another try outlives the page as well
		await missed.getByText('comes-back.png (Sails)', { exact: true }).waitFor();
		await page.unroute(where, broken);
		await missed.getByRole('button', { name: 'Retry', exact: true }).click();
		await said(page, 'Added "comes-back.png" to "Sails".');
		page.off('request', count);
		const kept = (await inAlbum(sails)).filter((item) => item.attachment_name === 'comes-back.png');
		assert.deepEqual([sent, kept.map((item) => item.caption)], [1, ['Kept with its file']], 'sent once, added once');
		for (const { id } of await inAlbum(sails)) await call(`/albums/${sails}/items/${id}`, 'DELETE', undefined, mira);

		go = await hold(page, '/api/albums', 'POST');
		await newName(page).fill('Floats');
		await newName(page).press('Enter');
		await again();
		assert.equal(await newName(page).inputValue(), '');
		await go();
		await card(page, 'Floats').waitFor();
		assert.equal(await newName(page).inputValue(), '');
		const floats = (await albumsOf(harbour)).filter((one) => one.name === 'Floats');
		assert.equal(floats.length, 1);
		await call(`/albums/${floats[0].id}`, 'DELETE', undefined, mira);
		await card(page, 'Floats').waitFor({ state: 'detached' });
		const later = new Promise((done) => (fail = done));
		const refuse = async (route) => { if (route.request().method() !== 'POST') return route.fallback(); await later; await route.fulfill({ status: 500, json: { error: 'disk is on fire' } }); };
		await page.route('**/api/albums', refuse);
		await newName(page).fill('Sinkers');
		await newName(page).press('Enter');
		await media.click();
		await tab(page).waitFor({ state: 'detached' });
		fail();
		await said(page, 'Sinkers');
		await page.unroute('**/api/albums', refuse);
		await media.click();
		await until('the name is back', async () => (await newName(page).inputValue()) === 'Sinkers');
		await newName(page).fill('');
	});

	await step('with albums beside the chat and on the page, closing one loses nothing typed in the other', async () => {
		await openWorkspace(page, { ...WORKSPACES.media, channel: 'harbour' });
		const stage = page.locator('.media-albums-full'), beside = page.locator('.media-albums-tab:not(.media-albums-full)');
		await newName(stage).fill('Typed on the page');
		await newName(beside).fill('Typed beside');
		assert.equal(await newName(stage).inputValue(), 'Typed on the page', 'each has its own');
		await newName(beside).fill('');
		await openWorkspace(page, { ...WORKSPACES.chat, channel: 'harbour' });
		await stage.waitFor({ state: 'detached' });
		await until('it waits beside the chat', async () => (await newName(beside).inputValue()) === 'Typed on the page');
		await again();
		assert.equal(await newName(page).inputValue(), 'Typed on the page');
		await newName(page).fill('');

		// A file that failed on one page is tried again on the other, with the words that stand beside it by now.
		const sails = (await albumsOf(harbour)).find((one) => one.name === 'Sails').id, where = `**/api/albums/${sails}/items`;
		const broken = (route) => (route.request().method() === 'POST' ? route.fulfill({ status: 500, json: { error: 'disk is on fire' } }) : route.fallback());
		await page.route(where, broken);
		await choose(page, 'Sails');
		await pick(page, () => tab(page).locator('.upload-local-pick').click(), 'twice.png', pictures[3]);
		await tab(page).getByRole('button', { name: 'Upload to album', exact: true }).click();
		await beside.locator('.album-missed').getByText('twice.png (Sails)', { exact: true }).waitFor();
		await page.unroute(where, broken);
		await beside.locator('.upload-local-spoiler').click();
		await openWorkspace(page, { ...WORKSPACES.media, channel: 'harbour' });
		await stage.locator('.album-missed').getByRole('button', { name: 'Retry', exact: true }).click();
		await until('it is in, and covered', async () => (await inAlbum(sails)).map((item) => item.spoiler).join() === 'true');
		await until('nothing offers it again', async () => (await beside.locator('.upload-local-copy span').textContent()) === 'Pick an image, video, or file to add.' && (await tab(page).locator('.album-missed').count()) === 0);
		assert.equal(await beside.getByRole('switch').getAttribute('aria-checked'), 'false');
		await call(`/albums/${sails}/items/${(await inAlbum(sails))[0].id}`, 'DELETE', undefined, mira);
		await openWorkspace(page, { ...WORKSPACES.chat, channel: 'harbour' });
		await stage.waitFor({ state: 'detached' });
	});

	await step('a new album does not take an open picture’s place', async () => {
		await choose(page, 'Nets');
		const fifth = (await inAlbum(nets))[4].attachment_name, go = await hold(page, '/api/albums', 'POST');
		await newName(page).fill('Floats');
		await newName(page).press('Enter');
		await row(page, fifth).locator('button.item-preview').click();
		await viewer(page).getByText(fifth, { exact: true }).waitFor();
		await go();
		await said(page, 'Created album "Floats".');
		const looked = page.waitForResponse((answer) => new URL(answer.url()).pathname === '/api/albums' && answer.request().method() === 'GET');
		const stir = await album(harbour, 'Stir'); // the page looks again
		await looked;
		await page.waitForTimeout(600);
		await viewer(page).getByText(fifth, { exact: true }).waitFor({ timeout: 1000 });
		await page.keyboard.press('Escape');
		await viewer(page).waitFor({ state: 'detached' });
		assert.equal(await tab(page).locator('.items-header-title strong').textContent(), 'Nets');
		for (const id of [stir, (await albumsOf(harbour)).find((one) => one.name === 'Floats').id]) await call(`/albums/${id}`, 'DELETE', undefined, mira);
		await card(page, 'Floats').waitFor({ state: 'detached' });
		await card(page, 'Stir').waitFor({ state: 'detached' });
	});

	await step('Enter presses the button it stands on', async () => {
		const boat = card(page, 'Boats');
		await boat.getByRole('button', { name: 'Add file to Boats', exact: true }).focus();
		assert.equal(await opensPicker(page, () => page.keyboard.press('Enter'), 20_000), true, '+ asks for a file');
		assert.equal(await viewer(page).count(), 0);
		await boat.getByRole('button', { name: 'Delete Boats', exact: true }).focus();
		await page.keyboard.press('Enter');
		await question(page).getByText('Delete album "Boats"?').waitFor();
		await page.keyboard.press('Escape');
		await question(page).waitFor({ state: 'detached' });
		assert.equal(await viewer(page).count(), 0);
		await boat.getByRole('button', { name: 'Open Boats preview 2', exact: true }).focus();
		await page.keyboard.press('Enter');
		await viewer(page).getByText('boat-2.png', { exact: true }).waitFor();
		assert.match(await viewer(page).locator('.viewer__facts').textContent(), /Boats.*2 \/ 3/);
		await page.keyboard.press('Escape');
		await viewer(page).waitFor({ state: 'detached' });
		await boat.getByRole('button', { name: 'Boats', exact: true }).focus();
		await picture(page, 'focus');
		await page.keyboard.press('Enter');
		await viewer(page).getByText('boat-1.png', { exact: true }).waitFor();
		await page.keyboard.press('Escape');
	});

	await step('in an open picture the arrows leaf in the order of the list, also after a press, and Escape closes', async () => {
		await choose(page, 'Boats');
		await row(page, 'boat-3.png').locator('button.item-preview').click();
		const at = (name, place) => until(`${name} is ${place}`, async () => (await viewer(page).locator('.viewer__name').textContent()) === name && (await viewer(page).locator('.viewer__facts').textContent()).includes(place));
		await at('boat-3.png', '1 / 3');
		await viewer(page).getByRole('button', { name: 'Next album item', exact: true }).click();
		await at('boat-2.png', '2 / 3');
		await page.keyboard.press('ArrowRight');
		await at('boat-1.png', '3 / 3');
		await page.keyboard.press('ArrowRight');
		await at('boat-3.png', '1 / 3');
		await viewer(page).getByRole('button', { name: 'boat-2.png', exact: true }).click();
		await at('boat-2.png', '2 / 3');
		await picture(page, 'viewer');
		await page.keyboard.press('Escape');
		await viewer(page).waitFor({ state: 'detached' });
	});

	await step('an open picture that somebody takes out closes and says so', async () => {
		const extra = await hang(harbour, boats, 'boat-4.png');
		await row(page, 'boat-4.png').locator('button.item-preview').click();
		await viewer(page).waitFor();
		await call(`/albums/${boats}/items/${extra}`, 'DELETE', undefined, mira);
		await viewer(page).waitFor({ state: 'detached' });
		await said(page, 'That one was just removed from the album.');
		await shows(page, ['boat-3.png', 'boat-2.png', 'boat-1.png']);
	});

	await step('an open picture that is covered meanwhile drops out of the search, and stays open under its cover', async () => {
		const surprise = await hang(harbour, boats, 'surprise-5.png');
		const search = tab(page).getByRole('searchbox');
		await search.fill('surprise');
		await row(page, 'surprise-5.png').locator('button.item-preview').click();
		await viewer(page).waitFor();
		await viewer(page).evaluate((node) => { node.dataset.same = 'yes'; });
		await call(`/albums/${boats}/items/${surprise}/spoiler`, 'PUT', { spoiler: true }, mira);
		await viewer(page).locator('.lid').waitFor();
		assert.equal(await viewer(page).getAttribute('data-same'), 'yes', 'it never closed in between');
		assert.equal(await viewer(page).getByText('surprise').count(), 0);
		await page.keyboard.press('Escape');
		await viewer(page).waitFor({ state: 'detached' });
		await search.fill('');
		await call(`/albums/${boats}/items/${surprise}`, 'DELETE', undefined, mira);
		await shows(page, ['boat-3.png', 'boat-2.png', 'boat-1.png']);
	});

	await step('the menu of an item goes with it, and keeps its entries on a bad line', async () => {
		const short = await hang(harbour, boats, 'short-5.png');
		await row(page, 'short-5.png').click({ button: 'right' });
		await page.getByRole('menuitem', { name: 'Edit title and caption', exact: true }).waitFor();
		await call(`/albums/${boats}/items/${short}`, 'DELETE', undefined, mira);
		await page.getByRole('menu').waitFor({ state: 'detached' });
		// The list of albums gets through and what is in them does not.
		await page.route('**/api/albums/*/items*', (route) => route.abort());
		const oars = await album(harbour, 'Oars');
		await card(page, 'Oars').waitFor();
		await row(page, 'boat-3.png').click({ button: 'right' });
		await page.getByRole('menuitem', { name: 'Edit title and caption', exact: true }).waitFor();
		await page.keyboard.press('Escape');
		await page.unroute('**/api/albums/*/items*');
		await call(`/albums/${oars}`, 'DELETE', undefined, mira);
		await card(page, 'Oars').waitFor({ state: 'detached' });
	});

	await step('the order and the view one chose are still there later', async () => {
		await tab(page).getByRole('button', { name: /^Sort items: / }).click();
		await page.getByRole('menuitemradio', { name: 'Oldest first', exact: true }).click();
		await tab(page).locator('.item-row').last().scrollIntoViewIfNeeded();
		await picture(page, 'grid');
		await dotsStandWell(page);
		assert.ok(await tab(page).evaluate((all) => all.scrollWidth <= all.clientWidth), 'nor does it as tiles');
		await tab(page).locator('.w-seg').getByText('List', { exact: true }).click();
		await openRoom(page, 'meadow');
		await shows(page, ['flower-2.png', 'flower-1.png']);
		assert.equal(await tab(page).locator('.item-list.grid-view').count(), 1, 'another room keeps its own');
		await page.reload();
		await openRoom(page, 'harbour');
		await card(page, 'Boats').waitFor();
		await choose(page, 'Boats');
		await shows(page, ['boat-1.png', 'boat-2.png', 'boat-3.png']);
		assert.equal(await tab(page).locator('.item-list.grid-view').count(), 0);
		await tab(page).locator('.item-row').last().scrollIntoViewIfNeeded();
		await picture(page, 'list');
		await dotsStandWell(page);
		assert.ok(await tab(page).evaluate((all) => all.scrollWidth <= all.clientWidth), 'nothing sticks out beside the chat');
	});

	await step('what was typed for one album does not follow into another', async () => {
		await choose(page, 'Boats');
		await caption(page).fill('Only for a boat');
		await choose(page, 'Nets');
		assert.equal(await caption(page).inputValue(), '');
		await choose(page, 'Boats');
		assert.equal(await caption(page).inputValue(), 'Only for a boat');
		await caption(page).fill('');
	});

	await step('an album whose picture is not here yet opens at it as soon as it is', async () => {
		const papers = await album(harbour, 'Papers');
		for (let n = 1; n <= 5; n++) await call(`/albums/${papers}/items`, 'POST', { attachmentUrl: await upload(harbour, mira, Buffer.from('a list'), `note-${n}.txt`), attachmentName: `note-${n}.txt`, attachmentMime: 'text/plain' }, mira);
		const drawn = 'drawn-6.png', go = await hold(page, `/api/albums/${papers}/items`);
		await hang(harbour, papers, drawn);
		await page.reload();
		await openRoom(page, 'harbour');
		await card(page, 'Papers').getByRole('button', { name: 'Papers', exact: true }).click();
		assert.equal(await viewer(page).count(), 0);
		await go();
		await viewer(page).getByText(drawn, { exact: true }).waitFor();
		await page.keyboard.press('Escape');
		await viewer(page).waitFor({ state: 'detached' });
		await call(`/albums/${papers}`, 'DELETE', undefined, mira);
		await card(page, 'Papers').waitFor({ state: 'detached' });
	});

	await step('nobody is offered what the server would refuse, and a covered name stays covered', async () => {
		const news = await room('news', 'announcement', mira, jonas);
		const posters = await album(news, 'Posters', 'poster-3.png', 'poster-4.png');
		const butler = await hang(news, posters, 'the-butler-5.png', mira, { spoiler: true });
		const theirs = await open(await device(jonas, { viewport: { width: 1600, height: 900 } }));
		await openWorkspace(theirs, { ...WORKSPACES.media, channel: 'news' });
		await row(theirs, 'poster-3.png').waitFor();
		assert.equal(await newName(theirs).count(), 0);
		assert.equal(await tab(theirs).getByRole('button', { name: /^(Add file|Delete|Upload)/ }).count(), 0);
		await tab(theirs).getByRole('button', { name: /^Sort items: / }).click();
		await theirs.getByRole('menuitemradio', { name: 'Manual order', exact: true }).click();
		assert.equal(await tab(theirs).locator('[draggable="true"]').count(), 0);
		await picture(theirs, 'only-looking');
		await theirs.context().close();

		await openRoom(page, 'news');
		await row(page, 'poster-3.png').waitFor();
		const search = tab(page).getByRole('searchbox');
		await search.fill('butler');
		await tab(page).getByText('No items match', { exact: false }).waitFor();
		await search.fill('');
		await tab(page).locator('.item-row').filter({ has: page.locator('.item-hidden') }).click({ button: 'right' });
		assert.deepEqual(await page.getByRole('menuitem').allTextContents().then((all) => all.map((text) => text.trim())), ['Show spoiler', 'Download', 'Edit title and caption', 'Remove spoiler', 'Delete']);
		await page.getByRole('menuitem', { name: 'Delete', exact: true }).click();
		await question(page).waitFor();
		assert.doesNotMatch(await question(page).textContent(), /butler/);
		await question(page).getByRole('button', { name: 'Delete', exact: true }).click();
		await said(page, 'Removed "Spoiler" from "Posters".');
		assert.ok(!(await inAlbum(posters)).some((item) => item.id === butler));
		await openRoom(page, 'harbour');
		await card(page, 'Boats').waitFor();
	});

	await step('a guest makes an album, and is not offered to send files', async () => {
		await call('/admin/policies/auth_policy', 'POST', { mode: 'open', allowGuest: true, allowRegister: true, emailVerifyRequired: false }, mira);
		const guest = await device({ ...(await call('/auth/guest', 'POST', { username: 'passer_by' })), guest: true });
		const theirs = await open(guest);
		await openRoom(theirs, 'harbour');
		await openWorkspace(theirs, { ...WORKSPACES.media, channel: 'harbour' });
		await newName(theirs).fill('Postcards');
		await newName(theirs).press('Enter');
		await card(theirs, 'Postcards').waitFor();
		assert.equal(await tab(theirs).getByRole('button', { name: /^(Add file|Upload)/ }).count(), 0);
		assert.equal(await caption(theirs).count(), 0);
		await guest.close();
		await call(`/albums/${(await albumsOf(harbour)).find((one) => one.name === 'Postcards').id}`, 'DELETE', undefined, mira);
		await card(page, 'Postcards').waitFor({ state: 'detached' });
	});

	await step('an item has the gallery’s menu: a tab of its own, a file, other words', async () => {
		const entries = () => page.getByRole('menuitem').allTextContents().then((all) => all.map((text) => text.trim()));
		const pressed = async (name) => page.getByRole('menuitem', { name, exact: true }).click();
		await choose(page, 'Boats');
		await row(page, 'boat-1.png').waitFor();
		const first = (await names(page))[0], dots = row(page, first).getByRole('button', { name: `Actions for ${first}`, exact: true });
		await dots.click();
		assert.deepEqual(await entries(), ['Open', 'Open in a new tab', 'Copy picture', 'Download', 'Edit title and caption', 'Mark as spoiler', 'Delete']);
		await picture(page, 'menu');
		const [opened] = await Promise.all([page.context().waitForEvent('page'), pressed('Open in a new tab')]);
		await opened.waitForLoadState();
		assert.ok(await opened.evaluate(() => document.images[0]?.naturalWidth > 0));
		await opened.close();
		await dots.click();
		const [file] = await Promise.all([page.waitForEvent('download'), pressed('Download')]);
		assert.equal(file.suggestedFilename(), first);
		await dots.click();
		await pressed('Open');
		await viewer(page).locator('.stand').click({ button: 'right', position: { x: 40, y: 40 } });
		assert.deepEqual(await entries(), ['Open in a new tab', 'Copy picture', 'Download', 'Edit title and caption', 'Mark as spoiler', 'Delete']);
		await picture(page, 'viewer-menu');
		await pressed('Edit title and caption');
		const form = page.getByRole('dialog', { name: 'Edit title and caption' });
		await form.getByLabel('Title', { exact: true }).fill('Back from the storm');
		await form.getByRole('button', { name: 'Save', exact: true }).click();
		await viewer(page).getByText('Back from the storm', { exact: true }).waitFor();
		await page.keyboard.press('Escape');
		await viewer(page).waitFor({ state: 'detached' });
		await row(page, 'Back from the storm').getByRole('button', { name: 'Actions for Back from the storm', exact: true }).click();
		await pressed('Edit title and caption');
		await form.getByLabel('Title', { exact: true }).fill(first);
		await form.getByRole('button', { name: 'Save', exact: true }).click();
		await form.waitFor({ state: 'detached' });
		await row(page, first).waitFor();
	});

	await step('an answer that gets lost on the way counts for what the server did, once', async () => {
		const lose = async (route) => {
			if (!['POST', 'DELETE'].includes(route.request().method())) return route.fallback();
			await route.fetch(); // the server hears it, and its answer never arrives
			return route.abort();
		};
		await page.route('**/api/albums**', lose);
		await page.route('**/api/albums/**', lose);
		await newName(page).fill('Buoys');
		await newName(page).press('Enter');
		await said(page, 'Created album "Buoys".');
		await pick(page, () => card(page, 'Buoys').getByRole('button', { name: 'Add file to Buoys', exact: true }).click(), 'red.png', pictures[1]);
		await said(page, 'Added "red.png" to "Buoys".');
		const [buoys, ...more] = (await albumsOf(harbour)).filter((one) => one.name === 'Buoys');
		assert.deepEqual([more.length, await has(buoys.id, 'red.png')], [0, 1]);
		await row(page, 'red.png').getByRole('button', { name: 'Actions for red.png', exact: true }).click();
		await page.getByRole('menuitem', { name: 'Delete', exact: true }).click();
		await question(page).getByRole('button', { name: 'Delete', exact: true }).click();
		await said(page, 'Removed "red.png" from "Buoys".');
		await card(page, 'Buoys').getByRole('button', { name: 'Delete Buoys', exact: true }).click();
		await question(page).getByRole('button', { name: 'Delete', exact: true }).click();
		await said(page, 'Deleted album "Buoys".');
		await card(page, 'Buoys').waitFor({ state: 'detached' });
		assert.equal(await tab(page).locator('.w-notice').count(), 0);
		await page.unroute('**/api/albums**', lose);
		await page.unroute('**/api/albums/**', lose);
	});

	await step('a file that did not get in is named with its album, and Retry does not send it twice', async () => {
		let sent = 0;
		page.on('request', (request) => { if (request.url().endsWith('/upload/resumable/init')) sent += 1; });
		const broken = (status) => (route) => (route.request().method() === 'POST' ? route.fulfill({ status, json: { error: 'disk is on fire' } }) : route.fallback());
		const add = (name) => pick(page, () => card(page, 'Nets').getByRole('button', { name: 'Add file to Nets', exact: true }).click(), name, pictures[3]);
		const down = broken(500), closed = broken(403), where = `**/api/albums/${nets}/items`;
		await page.route(where, down);
		await add('again.png');
		const missed = tab(page).locator('.album-missed');
		await missed.getByText('again.png (Nets)', { exact: true }).waitFor();
		assert.equal(await page.getByText('disk is on fire').count(), 0);
		await picture(page, 'not-uploaded');
		await page.unroute(where, down);
		await missed.getByRole('button', { name: 'Retry', exact: true }).click();
		await said(page, 'Added "again.png" to "Nets".');
		await missed.waitFor({ state: 'detached' });
		assert.deepEqual([sent, await has(nets, 'again.png')], [1, 1]);
		await page.route(where, closed);
		await add('never.png');
		await missed.getByText("You're not allowed to add anything here.").waitFor();
		assert.equal(await missed.getByRole('button', { name: 'Retry', exact: true }).count(), 0, 'nobody may, so there is nothing to try again');
		await page.unroute(where, closed);
		await missed.getByRole('button', { name: 'Close', exact: true }).click();

		// What waits in the form goes with what the form says when it is tried again.
		await choose(page, 'Nets');
		await pick(page, () => tab(page).locator('.upload-local-pick').click(), 'secret.png', pictures[4]);
		await page.route(where, down);
		await tab(page).getByRole('button', { name: 'Upload to album', exact: true }).click();
		await missed.getByText('secret.png (Nets)', { exact: true }).waitFor();
		await page.unroute(where, down);
		await tab(page).locator('.upload-local-spoiler').click();
		await caption(page).fill('Not before Friday');
		await missed.getByRole('button', { name: 'Retry', exact: true }).click();
		await said(page, 'Added "secret.png" to "Nets".');
		const secret = (await inAlbum(nets)).find((item) => item.attachment_name === 'secret.png');
		assert.deepEqual([secret.spoiler, secret.caption], [true, 'Not before Friday']);
		await page.route(where, closed);
		await add('nor-this.png');
		await missed.waitFor();
		await page.unroute(where, closed);

		// It stays until somebody closes it, and a page nobody touches asks for nothing.
		const asked = [];
		const note = (request) => { if (new URL(request.url()).pathname.startsWith('/api/albums')) asked.push(request.url()); };
		page.on('request', note);
		await page.waitForTimeout(25_000);
		page.off('request', note);
		assert.deepEqual(asked, []);
		await missed.getByRole('button', { name: 'Close', exact: true }).click();
		await missed.waitFor({ state: 'detached' });
	});

	await step('opening a room asks for its albums and for the one that is shown, not for every album', async () => {
		for (let n = 0; n < 6; n++) await album(meadow, `Field ${n}`, `field-${n}.png`);
		const asked = [], fresh = await (await device(mira, { viewport: { width: 1600, height: 900 } })).newPage();
		fresh.on('request', (request) => { const url = new URL(request.url()); if (url.pathname.startsWith('/api/albums')) asked.push(url.pathname + (url.searchParams.get('scopeId') ? ` of ${url.searchParams.get('scopeId')}` : '')); });
		await fresh.goto(app.origin);
		await openWorkspace(fresh, { ...WORKSPACES.media, channel: 'meadow' });
		await tab(fresh).locator('.album-card img').nth(6).waitFor();
		await fresh.waitForTimeout(1500);
		await picture(fresh, 'page');
		// Once more when the live connection comes up: what changed before that was not announced.
		const here = asked.filter((one) => one.includes('/items') || one.endsWith(` of ${meadow}`));
		assert.ok(here.length <= 4 && new Set(here).size === 2, asked.join('\n'));
		await fresh.close();
	});

	await step('on a phone everything is big enough for a finger, in every language, and nothing sticks out', async () => {
		// The page opens with the newest album, and that one has to have something in it.
		for (const { id, name } of await albumsOf(harbour)) if (!(await inAlbum(id)).length) { await call(`/albums/${id}`, 'DELETE', undefined, mira); await card(page, name).waitFor({ state: 'detached' }); }
		for (const language of ['th', 'es', 'en']) {
			const context = await app.phone(mira, language), phone = await open(context);
			await openRoom(phone, 'harbour');
			await phone.locator('.stage-bar .w-folio-trigger').tap();
			const { places } = JSON.parse(await readFile(new URL(`../src/lib/i18n/locales/${language}.json`, import.meta.url), 'utf8'));
			await phone.locator('.w-folio-sheet__row').filter({ has: phone.locator('.w-folio-sheet__label', { hasText: places.media }) }).first().tap();
			await tab(phone).locator('.item-row').first().waitFor();
			// What lies outside the screen may never load, so this waits for what is in sight.
			await phone.waitForFunction(() => [...document.querySelectorAll('.media-albums-tab img')].every((image) => {
				const { top, left } = image.getBoundingClientRect();
				return image.complete || top > innerHeight || left > innerWidth;
			}));
			await picture(phone, `phone-${language}`);
			assert.ok(await phone.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${language}: nothing sticks out`);
			// The name's own box is one line high; what it presses is the whole card.
			assert.deepEqual(await tooSmall(phone, '.media-albums-tab', '[role="switch"], .album-name'), [], language);
			await tab(phone).locator('.item-row').first().scrollIntoViewIfNeeded();
			await picture(phone, `phone-items-${language}`);
			await dotsStandWell(phone);
			await tab(phone).locator('.w-seg button, .w-seg label').last().tap();
			await tab(phone).locator('.item-list:not(.grid-view)').waitFor();
			await dotsStandWell(phone);
			await picture(phone, `phone-list-${language}`);
			await tab(phone).locator('.item-row button.item-preview').first().tap();
			await viewer(phone).waitFor();
			await picture(phone, `phone-viewer-${language}`);
			assert.deepEqual(await tooSmall(phone, '.viewer'), [], `${language}: the viewer`);
			await context.close();
		}
	});

	assert.deepEqual(errors, []);
	console.log('albums: all steps passed');
} catch (error) {
	await Promise.all(app.browser.contexts().flatMap((context) => context.pages()).map((page, n) => picture(page, `failed-${n}`).catch(() => {})));
	throw error;
} finally {
	await app.stop();
}
