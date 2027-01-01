// Tidying a gallery, in the real app against an empty server of its own, with made-up people:
// a wrong upload is taken out and leaves everybody else's page too, a comment with a typo is deleted,
// files a gallery cannot show and files that did not get through are named, an answer that gets lost on
// the way counts for what the server did, a copied link opens the very work it names (in a new tab, before
// signing in, with another server in use, pressed in chat, in a Project), a work opens in a tab of its own and is
// downloaded, and nothing opens by itself afterwards.
// Run from frontend, after a static build: node scripts/gallery-tidy-browser-smoke.mjs
// WABI_SMOKE_SCREENSHOTS=<folder> keeps pictures of the screen there.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright';
import { pictureRooms } from './picture-rooms.mjs';
import { openWorkspace, WORKSPACES } from './smoke-shell.mjs';

const app = await pictureRooms(chromium, 'gallery-tidy');
const { origin, errors, call, register, room, paint, device, open, openRoom, picture, tooSmall, step } = app;
const viewer = (page) => page.locator('.viewer');
const work = (page, name) => page.locator(`.works .work:has(.gallery-card[aria-label="Open ${name}"])`);
const card = (page, name) => page.locator(`.gallery-card[aria-label="Open ${name}"]`);
const dots = (page, name) => work(page, name).getByRole('button', { name: `Actions for ${name}`, exact: true });
const row = (page, name) => page.getByRole('menuitem', { name, exact: true });
const rows = (page) => page.getByRole('menuitem').allTextContents().then((all) => all.map((text) => text.trim()));
/** What everybody can do with a work, on its tile and in the viewer. */
/** In the order every menu of Wabi has. `mine`: what only whoever added it may do. */
const offers = (mine = false) => ['Open in a new tab', 'Copy link', 'Copy picture', 'Share to a room…', 'Download', ...(mine ? ['Edit title and caption', 'Mark as spoiler'] : []), 'Copy reference', ...(mine ? ['Remove from gallery'] : [])];
const question = (page) => page.getByRole('alertdialog');
const said = (page, text) => page.locator('.w-toast__msg', { hasText: text }).waitFor();
const add = (page, files) => page.locator('.gallery-channel input[type=file]').setInputFiles(files.map(([name, buffer]) => ({ name, mimeType: name.endsWith('.png') ? 'image/png' : 'application/octet-stream', buffer })));
/** Paste a picture, with nothing being written anywhere. */
const paste = (page, name, buffer) => page.evaluate(({ name, data }) => {
	const files = new DataTransfer();
	files.items.add(new File([Uint8Array.from(atob(data), (sign) => sign.charCodeAt(0))], name, { type: 'image/png' }));
	document.body.dispatchEvent(new ClipboardEvent('paste', { clipboardData: files, bubbles: true, cancelable: true }));
}, { name, data: buffer.toString('base64') });
const closeViewer = async (page) => {
	await viewer(page).getByRole('button', { name: 'Close image viewer', exact: true }).click();
	await viewer(page).waitFor({ state: 'detached' });
};
async function comment(page, words, x = 120, y = 90) {
	await viewer(page).locator('.picture__press').click({ position: { x, y } });
	const field = viewer(page).locator('.lightbox-feedback-input');
	if (words) await field.fill(words);
	else words = await field.inputValue();
	assert.ok(words, 'the words are still in the box');
	await field.press('Enter');
	await viewer(page).locator('.lightbox-feedback-comment', { hasText: words }).waitFor();
}
const comments = (page) => viewer(page).locator('.lightbox-feedback-comment').allTextContents();

try {
	const [mira, jonas] = [await register('mira'), await register('jonas')];
	const lounge = await room('lounge', 'text', mira, jonas);
	const art = await room('art', 'gallery', mira, jonas), attic = await room('attic', 'gallery', mira, jonas);
	const mural = await room('mural', 'planning', mira, jonas);
	const board = await room('board', 'forum', mira, jonas);
	const paintings = await paint(9);
	/** What the server has in a gallery, each with its album. */
	const entries = async (id) => {
		const all = [];
		for (const album of (await call(`/albums?scopeType=channel&scopeId=${id}`, 'GET', undefined, mira)).albums)
			all.push(...(await call(`/albums/${album.id}/items`, 'GET', undefined, mira)).items.map((item) => ({ ...item, album: album.id })));
		return all;
	};
	const works = async (id) => (await entries(id)).map((item) => item.attachment_name).sort();
	const takeOut = async (id, name) => { for (const item of await entries(id)) if (item.attachment_name === name) await call(`/albums/${item.album}/items/${item.id}`, 'DELETE', undefined, mira); };

	// One of the two has a profile picture, the other a letter.
	const form = new FormData();
	form.set('profilePicture', new Blob([paintings[7]], { type: 'image/png' }), 'me.png');
	const saved = await fetch(`${origin}/api/upload-profile-picture`, { method: 'POST', headers: { Authorization: `Bearer ${mira.accessToken}` }, body: form }).then((answer) => answer.json());
	await call('/user/settings', 'PUT', { avatarUrl: saved.profilePictureUrl }, mira);
	const face = saved.profilePictureUrl.split('/').pop();

	const mine = await device(mira), page = await open(mine);
	await openRoom(page, 'art');
	await add(page, ['harbour.png', 'tower.png', 'lake.png', 'wrong.png', 'cliff.png'].map((name, n) => [name, paintings[n]]));
	await card(page, 'cliff.png').waitFor();
	const theirs = await device(jonas), other = await open(theirs);
	await openRoom(other, 'art');

	await step('the three dots take a wrong upload out, after a second press, for everybody', async () => {
		// The other person looks at that very picture meanwhile.
		await card(other, 'wrong.png').click();
		await viewer(other).waitFor();
		await dots(page, 'wrong.png').click();
		await row(page, 'Remove from gallery').waitFor();
		assert.deepEqual(await rows(page), ['Open', ...offers(true)]);
		await picture(page, 'menu');
		await row(page, 'Remove from gallery').click();
		await question(page).getByRole('heading', { name: 'Remove “wrong.png” from the gallery?' }).waitFor();
		await picture(page, 'question');
		await question(page).getByRole('button', { name: 'Cancel', exact: true }).click();
		await question(page).waitFor({ state: 'detached' });
		assert.equal(await card(page, 'wrong.png').count(), 1);

		await dots(page, 'wrong.png').click();
		await row(page, 'Remove from gallery').click();
		await question(page).getByRole('button', { name: 'Remove from gallery', exact: true }).click();
		await card(page, 'wrong.png').waitFor({ state: 'detached' });
		await card(other, 'wrong.png').waitFor({ state: 'detached' });
		await viewer(other).waitFor({ state: 'detached' });
		await said(other, 'That work was just removed from the gallery.');
		assert.deepEqual(await works(art), ['cliff.png', 'harbour.png', 'lake.png', 'tower.png']);
	});

	await step('the keyboard goes on at the next work, and the viewer removes too', async () => {
		const order = await page.locator('.works .gallery-card').evaluateAll((all) => all.map((one) => one.getAttribute('aria-label')));
		const place = order.indexOf('Open lake.png'), next = order[place + 1] ?? order[place - 1];
		await dots(page, 'lake.png').focus();
		await page.keyboard.press('Enter');
		await row(page, 'Remove from gallery').waitFor();
		await page.keyboard.press('End');
		await page.keyboard.press('Enter');
		await question(page).getByRole('button', { name: 'Remove from gallery', exact: true }).focus();
		await page.keyboard.press('Enter');
		await card(page, 'lake.png').waitFor({ state: 'detached' });
		await page.waitForFunction(() => document.activeElement?.classList.contains('gallery-card'));
		assert.equal(await page.evaluate(() => document.activeElement.getAttribute('aria-label')), next);

		await card(page, 'tower.png').click();
		await viewer(page).getByRole('button', { name: 'More actions', exact: true }).click();
		await row(page, 'Remove from gallery').click();
		await question(page).getByRole('button', { name: 'Remove from gallery', exact: true }).click();
		await viewer(page).waitFor({ state: 'detached' });
		await card(page, 'tower.png').waitFor({ state: 'detached' });
		assert.deepEqual(await works(art), ['cliff.png', 'harbour.png']);
	});

	await step('title and caption can be changed by whoever added the work, and by nobody else', async () => {
		const form = page.getByRole('dialog', { name: 'Edit title and caption' });
		const title = form.getByLabel('Title', { exact: true }), caption = form.getByLabel('Caption', { exact: true });
		const save = form.getByRole('button', { name: 'Save', exact: true });
		await dots(page, 'harbour.png').click();
		await row(page, 'Edit title and caption').click();
		assert.equal(await title.inputValue(), 'harbour', 'the end of the file name is no part of the title');
		assert.ok(await title.evaluate((node) => node === document.activeElement));
		await title.fill('Harbour at dusk');
		await caption.fill('Second try, warmer light');
		await picture(page, 'words');
		// It does not get through: every word is still there.
		await page.route('**/words', (route) => route.abort());
		await save.click();
		await form.getByText('That wasn\'t saved. What you wrote is still here.').waitFor();
		assert.deepEqual([await title.inputValue(), await caption.inputValue()], ['Harbour at dusk', 'Second try, warmer light']);
		await picture(page, 'words-not-saved');
		await page.unroute('**/words');
		await save.click();
		await form.waitFor({ state: 'detached' });
		await work(page, 'Harbour at dusk').getByText('Harbour at dusk', { exact: true }).waitFor();
		// The other person's page shows it without a reload, and does not offer to change it.
		await card(other, 'Harbour at dusk').click();
		await viewer(other).getByText('Second try, warmer light', { exact: true }).waitFor();
		await closeViewer(other);
		await dots(other, 'Harbour at dusk').click();
		await row(other, 'Copy link').waitFor();
		assert.equal(await row(other, 'Edit title and caption').count(), 0);
		await other.keyboard.press('Escape');
		// From the viewer, and back to what it was for the rest of this check.
		await card(page, 'Harbour at dusk').click();
		const edit = async () => {
			await viewer(page).getByRole('button', { name: 'More actions', exact: true }).click();
			await row(page, 'Edit title and caption').click();
			await form.waitFor();
		};
		await edit();
		// Back closes what lies on top, and the picture under it stays open.
		await page.evaluate(() => history.back());
		await form.waitFor({ state: 'detached' });
		assert.ok(await viewer(page).isVisible());
		// An answer that never comes holds nobody: they can close it, and hear how it ended.
		let end;
		await page.route('**/words', (route) => { end = () => route.abort(); });
		await edit();
		await title.fill('Lost on the way');
		await save.click();
		await form.getByRole('button', { name: 'Cancel', exact: true }).click();
		await form.waitFor({ state: 'detached' });
		end();
		await page.locator('.w-toast__msg', { hasText: "The new title and caption weren't saved." }).waitFor();
		await page.unroute('**/words');
		await edit();
		await title.fill('harbour.png');
		await caption.fill('');
		await title.press('Enter');
		await form.waitFor({ state: 'detached' });
		await viewer(page).locator('.viewer__name', { hasText: 'harbour.png' }).waitFor();
		await closeViewer(page);
		await card(other, 'harbour.png').waitFor();
	});

	await step('a right-click opens the same menu where it was, and who may not remove is not offered it', async () => {
		// All of it in sight first: a click that has to scroll would move the place that was measured.
		await card(other, 'cliff.png').evaluate((node) => node.scrollIntoView({ block: 'center' }));
		const box = await card(other, 'cliff.png').boundingBox();
		await card(other, 'cliff.png').click({ button: 'right', position: { x: 60, y: 40 } });
		await row(other, 'Copy link').waitFor();
		assert.deepEqual(await rows(other), ['Open', ...offers()]);
		const menu = await other.getByRole('menu').boundingBox();
		assert.ok(Math.abs(menu.x - box.x - 60) < 12 && Math.abs(menu.y - box.y - 40) < 12, `the menu is at the pointer: ${JSON.stringify({ box, menu })}`);
		await other.keyboard.press('Escape');
		await other.getByRole('menu').waitFor({ state: 'detached' });
	});

	await step('a work opens in a tab of its own and comes down as a file, also where files need a signed link', async () => {
		const tile = card(other, 'cliff.png');
		/** The tab a press opens, and the picture in it. */
		const newTab = async (press) => {
			const [tab] = await Promise.all([theirs.waitForEvent('page'), press()]);
			await tab.waitForLoadState();
			assert.equal(await viewer(other).count(), 0, 'nothing opens here');
			const width = await tab.evaluate(() => document.images[0]?.naturalWidth ?? 0);
			const address = new URL(tab.url());
			await tab.close();
			assert.ok(width > 0, `the picture is there: ${address.pathname}`);
			assert.ok(address.pathname.startsWith('/uploads/'), address.pathname);
			return address;
		};
		const fromMenu = async (name) => { await dots(other, 'cliff.png').click(); await row(other, name).click(); };
		const comesDown = async (press) => {
			const [file] = await Promise.all([other.waitForEvent('download'), press()]);
			assert.equal(file.suggestedFilename(), 'cliff.png');
			assert.deepEqual(await readFile(await file.path()), paintings[4], 'the file somebody uploaded, whole');
		};
		await newTab(() => tile.click({ button: 'middle' }));
		await newTab(() => tile.click({ modifiers: ['ControlOrMeta'] }));
		await newTab(() => fromMenu('Open in a new tab'));
		await comesDown(() => fromMenu('Download'));

		const { stepupToken } = await call('/auth/stepup', 'POST', { password: app.password }, mira);
		const plainLinksWork = async (yes) => {
			const answer = await fetch(`${origin}/api/admin/policies/upload_links`, {
				method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${mira.accessToken}`, 'x-stepup-token': stepupToken }, body: JSON.stringify({ plainLinksWork: yes })
			});
			assert.ok(answer.ok, await answer.text());
		};
		await plainLinksWork(false);
		await other.reload();
		await openRoom(other, 'art');
		await tile.waitFor();
		assert.equal((await newTab(() => tile.click({ button: 'middle' }))).searchParams.get('lk'), '1');
		assert.equal((await newTab(() => fromMenu('Open in a new tab'))).searchParams.get('lk'), '1');
		await comesDown(() => fromMenu('Download'));
		// Pressed before the link is there: the tab opens once it is, and never an empty page.
		let ready;
		const held = new Promise((done) => (ready = done));
		await other.route('**/api/upload/links', async (route) => { await held; await route.continue().catch(() => {}); });
		await other.reload();
		await openRoom(other, 'art');
		await tile.waitFor();
		assert.match(await tile.getAttribute('href'), /^data:/);
		assert.equal((await newTab(async () => { await tile.click({ button: 'middle' }); ready(); })).searchParams.get('lk'), '1');
		await other.unroute('**/api/upload/links');
		await plainLinksWork(true);
		await other.reload();
		await openRoom(other, 'art');

		// The keyboard opens it here, with both keys a button knows.
		for (const key of ['Enter', ' ']) {
			await tile.focus();
			await other.keyboard.press(key);
			await viewer(other).waitFor();
			await closeViewer(other);
		}
	});

	await step('a film and a text open in Wabi in their own tab: as a bare file they would stay empty there', async () => {
		const film = Buffer.from(await other.evaluate(async () => {
			const canvas = Object.assign(document.createElement('canvas'), { width: 320, height: 240 }), pen = canvas.getContext('2d');
			const recorder = new MediaRecorder(canvas.captureStream(25)), parts = [];
			recorder.ondataavailable = (event) => parts.push(event.data);
			recorder.start();
			for (let n = 0; n < 12; n++) { pen.fillStyle = `hsl(${n * 30} 60% 50%)`; pen.fillRect(0, 0, 320, 240); await new Promise((done) => setTimeout(done, 40)); }
			await new Promise((done) => { recorder.onstop = done; recorder.stop(); });
			return new Promise((done) => { const reader = new FileReader(); reader.onload = () => done(reader.result.split(',')[1]); reader.readAsDataURL(new Blob(parts)); });
		}), 'base64');
		await page.locator('.gallery-channel input[type=file]').setInputFiles([
			{ name: 'waves.webm', mimeType: 'video/webm', buffer: film },
			{ name: 'about.md', mimeType: 'text/markdown', buffer: Buffer.from('# About the harbour') }
		]);
		const inTab = async (name) => {
			await card(other, name).waitFor();
			const [tab] = await Promise.all([theirs.waitForEvent('page'), card(other, name).click({ button: 'middle' })]);
			await tab.waitForLoadState();
			return tab;
		};
		const waves = await inTab('waves.webm');
		assert.ok(new URL(waves.url()).pathname.startsWith('/c/'), waves.url());
		await viewer(waves).locator('video').waitFor();
		await waves.waitForFunction(() => document.querySelector('.viewer video')?.videoWidth === 320);
		await waves.close();
		const about = await inTab('about.md');
		assert.ok(new URL(about.url()).pathname.startsWith('/c/'), about.url());
		await about.getByRole('heading', { name: 'About the harbour' }).waitFor();
		await about.close();
		await dots(other, 'about.md').click();
		const [file] = await Promise.all([other.waitForEvent('download'), row(other, 'Download').click()]);
		assert.equal(file.suggestedFilename(), 'about.md');
		await takeOut(art, 'waves.webm');
		await takeOut(art, 'about.md');
		await card(other, 'about.md').waitFor({ state: 'detached' });
	});

	await step('the opened picture has the same menu under the right button, and not the browser’s', async () => {
		await card(other, 'cliff.png').click();
		const box = await viewer(other).locator('.stand').boundingBox();
		await viewer(other).locator('.stand').click({ button: 'right', position: { x: 80, y: 60 } });
		await row(other, 'Download').waitFor();
		assert.deepEqual(await rows(other), offers());
		await picture(other, 'viewer-menu');
		// Something changes in the gallery meanwhile: the menu stays where somebody is about to press.
		const [{ album, attachment_url }] = await entries(art);
		await call(`/albums/${album}/items`, 'POST', { attachmentUrl: attachment_url, attachmentName: 'meanwhile.png', attachmentMime: 'image/png' }, mira);
		await card(other, 'meanwhile.png').waitFor({ state: 'attached' });
		assert.ok(await row(other, 'Download').isVisible(), 'the menu is still there');
		await takeOut(art, 'meanwhile.png');
		await card(other, 'meanwhile.png').waitFor({ state: 'detached' });
		const menu = await other.getByRole('menu').boundingBox();
		assert.ok(Math.abs(menu.x - box.x - 80) < 12 && Math.abs(menu.y - box.y - 60) < 12, `the menu is at the pointer: ${JSON.stringify({ box, menu })}`);
		const [file] = await Promise.all([other.waitForEvent('download'), row(other, 'Download').click()]);
		assert.equal(file.suggestedFilename(), 'cliff.png');
		assert.equal(await viewer(other).locator('.lightbox-markers .marker').count(), 0, 'and it sets no dot');
		await viewer(other).locator('.stand').click({ button: 'right', position: { x: 80, y: 60 } });
		await row(other, 'Download').waitFor();
		await other.keyboard.press('Escape');
		await other.getByRole('menu').waitFor({ state: 'detached' });
		assert.ok(await viewer(other).isVisible(), 'Escape closes the menu and leaves the picture');
		// A picture dragged away from here or from its tile says that it is one of Wabi's own.
		for (const from of [viewer(other).locator('.stand img').first(), card(other, 'cliff.png')]) {
			assert.ok(await from.evaluate((node) => {
				const dataTransfer = new DataTransfer();
				dataTransfer.setData('text/uri-list', location.href);
				node.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer }));
				return dataTransfer.types.includes('application/x-wabi-file');
			}), 'a dragged work is marked');
		}
		await viewer(other).locator('.stand').click({ button: 'right', position: { x: 80, y: 60 } });
		await row(other, 'Download').waitFor();
		await other.goBack();
		await viewer(other).waitFor({ state: 'detached' });
		await card(other, 'cliff.png').click();
		await viewer(other).waitFor();
		assert.equal(await other.getByRole('menu').count(), 0, 'the menu does not come back with the picture');
		await closeViewer(other);
	});

	await step('a covered work stays covered in a tab of its own', async () => {
		const [{ album, attachment_url }] = await entries(art);
		await call(`/albums/${album}/items`, 'POST', { attachmentUrl: attachment_url, attachmentName: 'secret.png', attachmentMime: 'image/png', spoiler: true }, mira);
		const lid = other.locator('.works .gallery-card[aria-label="Spoiler. Click to show it"]');
		await lid.waitFor();
		await lid.click({ button: 'right' });
		await row(other, 'Show spoiler').waitFor();
		assert.deepEqual(await rows(other), ['Show spoiler', ...offers().filter((name) => name !== 'Copy picture')]);
		await other.keyboard.press('Escape');
		const [tab] = await Promise.all([theirs.waitForEvent('page'), lid.click({ button: 'middle' })]);
		await viewer(tab).getByRole('button', { name: 'Spoiler. Click to show it', exact: true }).waitFor();
		assert.equal(await tab.getByText('secret', { exact: false }).count(), 0);
		await tab.close();
		assert.equal(await lid.count(), 1, 'here it is still covered too');
		await takeOut(art, 'secret.png');
		await lid.waitFor({ state: 'detached' });
	});

	await step('a room that covers everything: whoever looked under a cover passes on no name', async () => {
		const { id, channel } = await call('/channels', 'POST', { name: 'vault', channel_type: 'gallery', force_spoiler: true }, mira);
		await openRoom(page, 'vault');
		await page.locator('.gallery-channel input[type=file]').setInputFiles([{ name: 'the-butler.png', mimeType: 'image/png', buffer: paintings[1] }]);
		await page.locator('.works .gallery-card[aria-label="Spoiler. Click to show it"]').click();
		await dots(page, 'the-butler.png').click();
		await row(page, 'Copy reference').click();
		const copied = await page.evaluate(() => navigator.clipboard.readText());
		assert.match(copied, /item-/);
		assert.doesNotMatch(copied, /butler/);
		await openRoom(page, 'art');
		await card(page, 'harbour.png').waitFor();
		await call(`/channels/${id ?? channel.id}`, 'DELETE', undefined, mira);
	});

	await step('a removal that does not get through leaves the work and says so', async () => {
		await page.route('**/api/albums/**', (route) => (route.request().method() === 'DELETE' ? route.abort() : route.continue()));
		await dots(page, 'harbour.png').click();
		await row(page, 'Remove from gallery').click();
		await question(page).getByRole('button', { name: 'Remove from gallery', exact: true }).click();
		await said(page, "Couldn't remove it. Check your connection and try again.");
		assert.equal(await card(page, 'harbour.png').count(), 1);
		await page.unroute('**/api/albums/**');
	});

	await step('an answer that gets lost on the way counts for what the server did, once', async () => {
		const missed = page.locator('.gallery-missed');
		let dark = false, sent = 0;
		const count = (request) => { if (request.url().endsWith('/upload/resumable/init')) sent += 1; };
		const lose = (andAfterwards) => async (route) => {
			if (dark) return route.abort();
			if (!['POST', 'DELETE'].includes(route.request().method())) return route.continue();
			await route.fetch(); // the server hears it, and its answer never arrives
			dark = andAfterwards;
			return route.abort();
		};
		page.on('request', count);
		await page.route('**/api/albums/**', lose(false));
		await add(page, [['storm.png', paintings[3]]]);
		await card(page, 'storm.png').waitFor();
		assert.equal(await missed.count(), 0);
		await dots(page, 'storm.png').click();
		await row(page, 'Remove from gallery').click();
		await question(page).getByRole('button', { name: 'Remove from gallery', exact: true }).click();
		await card(page, 'storm.png').waitFor({ state: 'detached' });
		assert.deepEqual(await works(art), ['cliff.png', 'harbour.png']);
		await page.unroute('**/api/albums/**');
		// The line stays away, so nobody can say whether it went in. Another try finds it there.
		await page.route('**/api/albums/**', lose(true));
		await add(page, [['dusk.png', paintings[4]]]);
		await missed.getByText('dusk.png', { exact: true }).waitFor();
		dark = false;
		await page.unroute('**/api/albums/**');
		await missed.getByRole('button', { name: 'Retry', exact: true }).click();
		await missed.waitFor({ state: 'detached' });
		await card(page, 'dusk.png').waitFor();
		assert.deepEqual(await works(art), ['cliff.png', 'dusk.png', 'harbour.png']);
		assert.equal(sent, 2, 'each picture was sent once');
		page.off('request', count);
		await takeOut(art, 'dusk.png');
		await card(page, 'dusk.png').waitFor({ state: 'detached' });
	});

	await step('a picture is pasted into the gallery on top, and into no other', async () => {
		await page.getByRole('button', { name: /\battic\b/ }).first().click({ modifiers: ['Alt'] });
		const preview = page.locator('.glance-dialog .gallery-channel');
		await preview.getByText('No works yet').waitFor();
		await paste(page, 'pasted.png', paintings[4]);
		await preview.locator('.gallery-card[aria-label="Open pasted.png"]').waitFor();
		await page.keyboard.press('Escape');
		await preview.waitFor({ state: 'detached' });
		// An open picture is on top as well: behind it nobody would see what they add.
		await card(page, 'cliff.png').click();
		await viewer(page).waitFor();
		await paste(page, 'unseen.png', paintings[4]);
		await page.waitForTimeout(1500);
		await closeViewer(page);
		// The room shows something else over its gallery, which is still there underneath.
		const hide = (hidden) => page.evaluate((hidden) => { document.querySelector('.main-content .gallery-channel').parentElement.style.display = hidden ? 'none' : ''; }, hidden);
		await hide(true);
		await paste(page, 'behind.png', paintings[4]);
		await page.waitForTimeout(1500);
		await hide(false);
		// Somebody who is in another gallery beside this one means that one.
		await page.evaluate((data) => {
			const other = document.body.appendChild(Object.assign(document.createElement('div'), { className: 'gallery-channel', innerHTML: '<button>There</button>' }));
			// On a button in there, and after a press on an empty spot, which leaves the focus on the page.
			for (const at of [other.firstChild, document.body]) {
				const files = new DataTransfer();
				files.items.add(new File([Uint8Array.from(atob(data), (sign) => sign.charCodeAt(0))], 'beside.png', { type: 'image/png' }));
				document.activeElement?.blur();
				at.dispatchEvent(new ClipboardEvent('paste', { clipboardData: files, bubbles: true, cancelable: true }));
				other.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
			}
			other.remove();
		}, paintings[4].toString('base64'));
		await page.waitForTimeout(1500);
		assert.deepEqual(await works(attic), ['pasted.png']);
		assert.deepEqual(await works(art), ['cliff.png', 'harbour.png']);
		await paste(page, 'seen.png', paintings[4]);
		await card(page, 'seen.png').waitFor();
		await takeOut(art, 'seen.png');
		await card(page, 'seen.png').waitFor({ state: 'detached' });
		// Pressed in the one beside it, then opened another room in the middle: that is where they are now.
		await page.evaluate(() => {
			const other = document.body.appendChild(Object.assign(document.createElement('div'), { id: 'beside', className: 'gallery-channel', textContent: 'There' }));
			other.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
		});
		await page.getByRole('button', { name: /\battic\b/ }).first().click();
		await card(page, 'pasted.png').waitFor();
		await paste(page, 'moved.png', paintings[4]);
		await card(page, 'moved.png').waitFor();
		assert.deepEqual(await works(attic), ['moved.png', 'pasted.png']);
		assert.deepEqual(await works(art), ['cliff.png', 'harbour.png']);
		await page.evaluate(() => document.getElementById('beside').remove());
		await takeOut(attic, 'moved.png');
		await page.getByRole('button', { name: /\bart\b/ }).first().click();
		await card(page, 'harbour.png').waitFor();
	});

	await step('two quick presses send one comment', async () => {
		let sent = 0;
		await page.route('**/feedback', async (route) => {
			if (route.request().method() === 'POST') { sent += 1; await new Promise((resolve) => setTimeout(resolve, 700)); }
			await route.continue();
		});
		await card(page, 'harbour.png').click();
		await viewer(page).locator('.picture__press').click({ position: { x: 90, y: 70 } });
		const field = viewer(page).locator('.lightbox-feedback-input');
		await field.fill('Once is enough');
		await field.press('Enter');
		await field.press('Enter');
		assert.ok(await viewer(page).getByRole('button', { name: 'Send feedback', exact: true }).isDisabled());
		await viewer(page).locator('.lightbox-feedback-comment', { hasText: 'Once is enough' }).waitFor();
		await page.waitForTimeout(900);
		assert.deepEqual([sent, await comments(page)], [1, ['Once is enough']]);
		await page.unroute('**/feedback');
		await closeViewer(page);
	});

	await step('a comment of one’s own can be deleted, somebody else’s cannot', async () => {
		await card(page, 'cliff.png').click();
		await comment(page, 'The light is right');
		await card(other, 'cliff.png').click();
		await viewer(other).locator('.lightbox-feedback-comment', { hasText: 'The light is right' }).waitFor();
		// Somebody who has the same picture open sees it come, and keeps their own half-written words.
		await viewer(page).locator('.picture__press').click({ position: { x: 200, y: 90 } });
		await viewer(page).locator('.lightbox-feedback-input').fill('Half a thought');
		await comment(other, 'Move the hree', 260, 160);
		await viewer(page).locator('.lightbox-feedback-comment', { hasText: 'Move the hree' }).waitFor();
		// Pressing again moves the spot and keeps the words.
		await viewer(other).locator('.picture__press').click({ position: { x: 60, y: 200 } });
		await viewer(other).locator('.lightbox-feedback-input').fill('Darker sky');
		await comment(other, null, 400, 60);
		const remove = viewer(other).getByRole('button', { name: 'Delete comment', exact: true });
		assert.equal(await remove.count(), 2);
		await picture(other, 'comments');
		await remove.first().click();
		await question(other).getByText('Move the hree').waitFor();
		await picture(other, 'comment-question');
		// Escape answers the question and leaves the picture open; the arrows do not leaf behind it.
		await other.keyboard.press('ArrowRight');
		await other.keyboard.press('Escape');
		await question(other).waitFor({ state: 'detached' });
		assert.equal(await viewer(other).locator('.viewer__name').textContent(), 'cliff.png');
		assert.equal((await comments(other)).length, 3);
		await remove.first().click();
		await question(other).getByRole('button', { name: 'Delete comment', exact: true }).click();
		await viewer(other).locator('.lightbox-feedback-comment', { hasText: 'Move the hree' }).waitFor({ state: 'detached' });
		assert.deepEqual(await comments(other), ['The light is right', 'Darker sky']);
		assert.equal(await viewer(other).locator('.marker').count(), 2, 'its dot goes with it');
		await closeViewer(other);
		await viewer(page).locator('.lightbox-feedback-comment', { hasText: 'Move the hree' }).waitFor({ state: 'detached' });
		await viewer(page).locator('.lightbox-feedback-comment', { hasText: 'Darker sky' }).waitFor();
		assert.equal(await viewer(page).locator('.lightbox-feedback-input').inputValue(), 'Half a thought');
		await viewer(page).locator('.lightbox-feedback-input').fill('');
		await closeViewer(page);
		await card(page, 'cliff.png').click();
		await viewer(page).locator('.lightbox-feedback-comment', { hasText: 'Darker sky' }).waitFor();
		assert.deepEqual(await comments(page), ['The light is right', 'Darker sky']);
		await closeViewer(page);
	});

	await step('whoever has a profile picture is shown with it', async () => {
		await add(other, [['sketch.png', paintings[8]]]);
		await card(page, 'sketch.png').waitFor();
		const chip = (name) => page.locator(`.creator-chip[title="${name}"] .stamp`);
		assert.ok((await chip('mira').locator('img').getAttribute('src')).includes(face));
		assert.equal((await chip('jonas').textContent()).trim(), 'J');
		await page.locator('.creator-chip[title="mira"]').click();
		await page.waitForFunction(() => { const image = document.querySelector('.gallery-person .stamp img'); return image?.complete && image.naturalWidth > 0; });
		await picture(page, 'person');
		await card(page, 'cliff.png').click();
		assert.ok((await viewer(page).locator('.stamp img').getAttribute('src')).includes(face));
		await closeViewer(page);
		await page.getByRole('button', { name: 'Show all', exact: true }).click();
	});

	await step('files that were left out are named, and so are files that did not get through', async () => {
		// Somebody who scrolled down sees it as well.
		await page.setViewportSize({ width: 1280, height: 480 });
		assert.ok(await page.locator('.gallery-content').evaluate((node) => { node.scrollTop = node.scrollHeight; return node.scrollTop; }) > 50);
		await add(page, [['sources.zip', Buffer.from('PK')]]);
		const zip = page.locator('.gallery-skipped').getByText('sources.zip', { exact: true });
		await zip.waitFor();
		assert.ok(await zip.evaluate((node) => { const { x, y } = node.getBoundingClientRect(); return node.contains(document.elementFromPoint(x + 4, y + 4)); }), 'in sight');
		await page.locator('.gallery-skipped').getByRole('button', { name: 'Close', exact: true }).click();
		await zip.waitFor({ state: 'detached' });
		await page.setViewportSize({ width: 1280, height: 800 });
		// An upload without an answer keeps trying for a while before it is given up.
		page.setDefaultTimeout(90_000);
		let online = false;
		await page.route('**/api/upload/resumable/init', (route) => (online || !route.request().postData().includes('beach.png') ? route.continue() : route.abort()));
		await add(page, [['fields.png', paintings[5]], ['sources.zip', Buffer.from('PK')], ['beach.png', paintings[6]], ['song.mp3', Buffer.from('ID3')]]);
		const left = page.locator('.gallery-skipped'), missed = page.locator('.gallery-missed');
		// An upload without an answer keeps trying for about 45 seconds before it is given up.
		await left.getByText('sources.zip, song.mp3', { exact: true }).waitFor({ timeout: 90_000 });
		await missed.getByText('beach.png', { exact: true }).waitFor();
		await page.locator('.gallery-uploaded', { hasText: 'Uploaded 1 of 4 files' }).waitFor();
		await picture(page, 'files-named');
		online = true;
		await missed.getByRole('button', { name: 'Retry', exact: true }).click();
		await card(page, 'beach.png').waitFor();
		assert.equal(await missed.count(), 0);
		assert.equal(await left.count(), 0);
		await page.unroute('**/api/upload/resumable/init');
		// A no from the server is said as one, and offers no other try.
		await page.route('**/api/upload/resumable/init', (route) => route.fulfill({ status: 403, json: { error: 'Guests cannot upload files' } }));
		await add(page, [['meadow.png', paintings[5]]]);
		await missed.getByText("You're not allowed to add anything here.").waitFor();
		assert.equal(await missed.getByRole('button', { name: 'Retry', exact: true }).count(), 0);
		await missed.getByRole('button', { name: 'Close', exact: true }).click();
		await page.unroute('**/api/upload/resumable/init');
	});

	await step('an upload goes on while somebody looks at something else, and says when it is done', async () => {
		const before = await works(art), held = [];
		let sent = 0;
		await page.route('**/api/upload/resumable/init', async (route) => { sent += 1; await new Promise((go) => held.push(go)); await route.continue(); });
		const next = async (count) => { while (held.length < count) await page.waitForTimeout(50); held[count - 1](); };
		await add(page, [['far.png', paintings[5]], ['near.png', paintings[6]]]);
		const going = page.locator('.gallery-sending');
		await going.getByText('Uploading: 0 of 2 are in.', { exact: false }).waitFor();
		await openRoom(page, 'lounge');
		await page.locator('.gallery-channel').waitFor({ state: 'detached' });
		await next(1);
		while (held.length < 2) await page.waitForTimeout(50); // the second one is on its way
		// Coming back shows how far it is, and the first one is there.
		await openRoom(page, 'art');
		await going.getByText('Uploading: 1 of 2 are in.', { exact: false }).waitFor();
		await card(page, 'far.png').waitFor();
		await picture(page, 'upload-going-on');
		// More can come after them.
		await add(page, [['last.png', paintings[4]]]);
		await going.getByText('1 of 3', { exact: false }).waitFor();
		await openRoom(page, 'lounge');
		await page.locator('.gallery-channel').waitFor({ state: 'detached' });
		await next(2); await next(3);
		await said(page, 'All 3 files are in art now.');
		await page.locator('.w-toast').getByRole('button', { name: 'Open', exact: true }).click();
		for (const name of ['far.png', 'near.png', 'last.png']) await card(page, name).waitFor();
		assert.equal(await page.locator('.gallery-uploaded').count(), 0, 'it was said already');
		assert.equal(sent, 3, 'each file was sent once');
		// What does not get through waits in its gallery.
		await page.unroute('**/api/upload/resumable/init');
		await page.route('**/api/upload/resumable/init', async (route) => { await page.waitForTimeout(500); await route.abort(); });
		await add(page, [['lost.png', paintings[3]]]);
		await openRoom(page, 'lounge');
		await said(page, '0 of 1 files made it into art.');
		await openRoom(page, 'art');
		await page.unroute('**/api/upload/resumable/init');
		await page.locator('.gallery-missed').getByText('lost.png', { exact: true }).waitFor();
		await page.locator('.gallery-missed').getByRole('button', { name: 'Retry', exact: true }).click();
		await card(page, 'lost.png').waitFor();
		// Stop ends one that hangs. It keeps the cover it was meant to have, and a file nobody can add uses up no cover.
		const cover = page.locator('.gallery-hide [role=switch]').first();
		const on = (state) => page.locator(`.gallery-hide [role=switch][aria-checked=${state}]`).first().waitFor();
		await cover.click();
		await add(page, [['sources.zip', Buffer.from('PK')]]);
		await page.locator('.gallery-skipped').getByText('sources.zip', { exact: true }).waitFor();
		await on(true);
		await page.route('**/api/upload/resumable/init', () => {});
		await add(page, [['hanging.png', paintings[3]]]);
		await on(false);
		await going.getByRole('button', { name: 'Stop', exact: true }).click();
		await going.waitFor({ state: 'detached' });
		await page.locator('.gallery-missed').getByText('hanging.png', { exact: true }).waitFor();
		await on(true);
		await page.unroute('**/api/upload/resumable/init');
		await page.locator('.gallery-missed').getByRole('button', { name: 'Retry', exact: true }).click();
		await page.locator('.gallery-card[aria-label="Spoiler. Click to show it"]').first().waitFor();
		await on(false);
		await takeOut(art, 'hanging.png');
		await page.locator('.gallery-card[aria-label="Spoiler. Click to show it"]').first().waitFor({ state: 'detached' });
		for (const name of ['far.png', 'near.png', 'last.png', 'lost.png']) { await takeOut(art, name); await card(page, name).waitFor({ state: 'detached' }); }
		assert.deepEqual(await works(art), before);
		page.setDefaultTimeout(20_000);
	});

	let link = '';
	await step('a copied link opens that work in a new tab, also for somebody else and with an old one', async () => {
		await dots(page, 'harbour.png').click();
		await row(page, 'Copy link').click();
		await said(page, 'Link copied');
		link = await page.evaluate(() => navigator.clipboard.readText());
		assert.match(link, new RegExp(`^${origin}/c/${art}\\?ref=gallery_work%3Aalbum-.+-item-.+$`));
		for (const context of [mine, theirs]) {
			const tab = await open(context, link);
			await viewer(tab).waitFor();
			assert.equal(await viewer(tab).locator('.viewer__name').textContent(), 'harbour.png');
			assert.equal(new URL(tab.url()).pathname + new URL(tab.url()).search, '/', 'a reload later does not throw the reader back here');
			if (context === mine) await picture(tab, 'link-new-tab');
			await closeViewer(tab);
			// Coming back to the room does not open it again.
			await openRoom(tab, 'lounge');
			await openRoom(tab, 'art');
			await card(tab, 'harbour.png').waitFor();
			assert.equal(await viewer(tab).count(), 0);
			await tab.close();
		}
	});

	await step('a link opened before signing in opens its work afterwards', async () => {
		const context = await device(null), tab = await context.newPage();
		await tab.goto(link);
		await tab.locator('.login-auth-panel input[autocomplete="username"]').fill('jonas');
		await tab.locator('.login-auth-panel input[type="password"]').fill(app.password);
		await tab.keyboard.press('Enter');
		await viewer(tab).waitFor();
		assert.equal(await viewer(tab).locator('.viewer__name').textContent(), 'harbour.png');
		await context.close();
	});

	await step('an old link that names another room finds the work all the same', async () => {
		// The link used to name the room somebody came from: a chat, or another gallery.
		for (const wrong of [lounge, attic]) {
			const tab = await open(theirs, link.replace(art, wrong));
			await viewer(tab).waitFor();
			assert.equal(await viewer(tab).locator('.viewer__name').textContent(), 'harbour.png');
			await closeViewer(tab);
			await card(tab, 'cliff.png').waitFor();
			await tab.close();
		}
	});

	await step('a link opens on its own server and leaves the remembered one alone', async () => {
		const context = await device(jonas);
		await context.addInitScript(() => {
			if (location.protocol === 'about:' || localStorage.getItem('wabi.serverUrl')) return;
			localStorage.setItem('wabi.serverUrl', 'http://127.0.0.1:9');
			localStorage.setItem('wabi.serverUrlRemember', 'true');
			localStorage.setItem('wabi.serverUrlCachedAt', String(Date.now()));
		});
		const tab = await context.newPage();
		await tab.goto(link);
		await viewer(tab).waitFor();
		assert.equal(await viewer(tab).locator('.viewer__name').textContent(), 'harbour.png');
		assert.deepEqual(await tab.evaluate(() => ['wabi.serverUrl', 'wabi.nextWindow.serverUrl'].map((key) => localStorage.getItem(key))), ['http://127.0.0.1:9', 'http://127.0.0.1:9']);
		// This tab stays there, also after a reload.
		await tab.reload();
		await tab.locator('.main-content .chat-surface').first().waitFor();
		await context.close();
	});

	await step('a covered document stays covered: its link leads to it and opens nothing', async () => {
		const [{ album, attachment_url }] = await entries(art);
		const hidden = await call(`/albums/${album}/items`, 'POST', { attachmentUrl: attachment_url, attachmentName: 'ending.pdf', attachmentMime: 'application/pdf', spoiler: true }, mira);
		const id = `album-${album}-item-${hidden.item.id}`;
		const tab = await open(theirs, `${origin}/c/${art}?ref=${encodeURIComponent(`gallery_work:${id}`)}`), windows = theirs.pages().length;
		await tab.waitForFunction((id) => document.activeElement?.classList.contains('gallery-card') && document.activeElement.dataset.work === id, id);
		assert.equal(await tab.evaluate(() => document.activeElement.getAttribute('aria-label')), 'Spoiler. Click to show it');
		await tab.waitForTimeout(500);
		assert.deepEqual([theirs.pages().length, await viewer(tab).count(), await tab.getByText('ending', { exact: false }).count()], [windows, 0, 0]);
		await picture(tab, 'link-covered');
		await tab.close();
		await takeOut(art, 'ending.pdf');
	});

	await step('a guest looks, and is not offered what the server would refuse', async () => {
		await call('/admin/policies/auth_policy', 'POST', { mode: 'open', allowGuest: true, allowRegister: true, emailVerifyRequired: false }, mira);
		const guest = await device({ ...(await call('/auth/guest', 'POST', { username: 'passer_by' })), guest: true });
		const tab = await open(guest);
		await openRoom(tab, 'art');
		await card(tab, 'cliff.png').waitFor();
		assert.equal(await tab.locator('.gallery-upload, .gallery-hide').count(), 0);
		await dots(tab, 'cliff.png').click();
		await row(tab, 'Copy link').waitFor();
		assert.deepEqual(await rows(tab), ['Open', ...offers()]);
		await tab.keyboard.press('Escape');
		await paste(tab, 'mine.png', paintings[4]);
		await said(tab, "You're not allowed to add anything here.");
		await picture(tab, 'guest');
		await guest.close();
	});

	await step('the link works where the browser gives a page no clipboard', async () => {
		const plain = await device(mira);
		await plain.addInitScript(() => Object.defineProperty(Navigator.prototype, 'clipboard', { get: () => undefined }));
		const tab = await open(plain);
		await openRoom(tab, 'art');
		await card(tab, 'beach.png').click();
		await viewer(tab).getByRole('button', { name: 'More actions', exact: true }).click();
		await row(tab, 'Copy link').click();
		await said(tab, 'Link copied');
		await closeViewer(tab);
		await tab.locator('.gallery-search input').focus();
		await tab.keyboard.press('ControlOrMeta+v');
		assert.match(await tab.locator('.gallery-search input').inputValue(), new RegExp(`/c/${art}\\?ref=gallery_work`));
		await plain.close();
	});

	await step('pressed in chat, a copied link opens here; a post’s link and a reply’s open their thread', async () => {
		const started = await call(`/forum/${board}/threads`, 'POST', { title: 'Where to hang it', body: 'By the door?' }, mira);
		const post = started.post_id;
		await call(`/forum/${board}/threads/${started.thread_id}/posts`, 'POST', { body: 'Next to the window' }, jonas);
		await openRoom(page, 'lounge');
		const field = page.locator('.composer__input').first();
		await field.fill(`look at this ${link}`);
		await field.press('Enter');
		const before = mine.pages().length;
		const anchor = page.locator('.message a[href*="gallery_work"]').first();
		await anchor.click();
		await viewer(page).waitFor();
		assert.equal(await viewer(page).locator('.viewer__name').textContent(), 'harbour.png');
		assert.equal(mine.pages().length, before, 'no second copy of the app');
		await closeViewer(page);
		const tab = await open(theirs, `${origin}/c/${board}?ref=${encodeURIComponent(`forum_post:${post}`)}`);
		await tab.getByText('By the door?').and(tab.locator(':visible')).first().waitFor();
		const reply = tab.locator('.forum-reply', { hasText: 'Next to the window' });
		await reply.getByRole('button', { name: 'Actions for jonas’s reply', exact: true }).click();
		await row(tab, 'Copy link').click();
		const replyLink = await tab.evaluate(() => navigator.clipboard.readText());
		await tab.goto('about:blank');
		await tab.goto(replyLink);
		await reply.waitFor();
		await tab.close();
	});

	await step('a preview that was closed stays closed when the list of rooms changes', async () => {
		await openRoom(page, 'lounge');
		await page.locator('.message a[href*="gallery_work"]').first().click({ modifiers: ['Alt'] });
		await viewer(page).waitFor();
		await closeViewer(page);
		await page.locator('.glance-dialog .gallery-channel').evaluate((node) => { node.dataset.kept = 'yes'; });
		await room('newcomer', 'text', mira);
		await page.getByRole('button', { name: /\bnewcomer\b/, includeHidden: true }).first().waitFor({ state: 'attached' });
		await page.waitForTimeout(500);
		assert.equal(await page.locator('.glance-dialog .gallery-channel[data-kept]').count(), 1, 'the preview is still the same one');
		assert.equal(await viewer(page).count(), 0);
		await page.keyboard.press('Escape');
		await page.locator('.glance-dialog').waitFor({ state: 'detached' });
	});

	await step('in a Project, comments and links belong to the Project and not to the room one came from', async () => {
		const album = (await call('/albums', 'POST', { scopeType: 'channel', scopeId: mural, name: 'mural' }, mira)).album.id;
		const listed = (await call(`/albums?scopeType=channel&scopeId=${art}`, 'GET', undefined, mira)).albums[0].id;
		const source = (await call(`/albums/${listed}/items`, 'GET', undefined, mira)).items[0];
		await call(`/albums/${album}/items`, 'POST', { attachmentUrl: source.attachment_url, attachmentName: 'wall.png', attachmentMime: 'image/png' }, mira);
		await openRoom(page, 'lounge');
		await openWorkspace(page, { ...WORKSPACES.project, channel: 'lounge' });
		await page.locator('.project-tabs button', { hasText: /^(Resources|More)/ }).last().click();
		await page.getByRole('menuitemradio', { name: 'Gallery', exact: true }).click();
		await card(page, 'wall.png').click();
		await comment(page, 'Meant for the mural');
		await viewer(page).getByRole('button', { name: 'More actions', exact: true }).click();
		await row(page, 'Copy link').click();
		const projectLink = await page.evaluate(() => navigator.clipboard.readText());
		assert.ok(projectLink.startsWith(`${origin}/c/${mural}?ref=`), projectLink);
		await closeViewer(page);
		const tab = await open(theirs, projectLink);
		await viewer(tab).waitFor();
		await viewer(tab).locator('.lightbox-feedback-comment', { hasText: 'Meant for the mural' }).waitFor();
		await closeViewer(tab);
		// The link is used up: another page of the Project stays where it is put.
		await tab.locator('.project-tabs button').first().click();
		await tab.locator('.gallery-channel').waitFor({ state: 'detached' });
		await tab.close();
		// Hearing elsewhere that an upload is done leads back to the Gallery page, and not to the board.
		await page.route('**/api/upload/resumable/init', async (route) => { await page.waitForTimeout(1500); await route.continue(); });
		await add(page, [['frieze.png', paintings[4]]]);
		await openRoom(page, 'lounge');
		await page.locator('.gallery-channel').waitFor({ state: 'detached' });
		await said(page, 'Your file is in mural now.');
		await page.unroute('**/api/upload/resumable/init');
		await page.locator('.w-toast').getByRole('button', { name: 'Open', exact: true }).click();
		await card(page, 'frieze.png').waitFor();
	});

	await step('a link to a removed work or place, and one into a room that is closed to this person, say so', async () => {
		const gone = (await entries(art)).find((item) => item.attachment_name === 'harbour.png');
		assert.ok(link.includes(gone.id));
		await takeOut(art, 'harbour.png');
		const tab = await open(theirs, link);
		await said(tab, "Couldn't find that work. It was probably removed.");
		await card(tab, 'beach.png').waitFor();
		assert.equal(await viewer(tab).count(), 0);
		await picture(tab, 'link-gone');
		await tab.close();
		// A room only admins may open: its link does not say what is in it, whichever room it names.
		const vault = await room('vault', 'gallery', mira);
		await call(`/server-center/channel-gates/${vault}`, 'PUT', { minRole: 'admin' }, mira);
		const kept = (await call('/albums', 'POST', { scopeType: 'channel', scopeId: vault, name: 'vault' }, mira)).album.id;
		const { item } = await call(`/albums/${kept}/items`, 'POST', { attachmentUrl: gone.attachment_url, attachmentName: 'kept.png', attachmentMime: 'image/png' }, mira);
		const hiddenWork = encodeURIComponent(`gallery_work:album-${kept}-item-${item.id}`);
		for (const [named, answer] of [[vault, 'You cannot open the room this link points to.'], [art, "Couldn't find that work. It was probably removed."]]) {
			const closed = await open(theirs, `${origin}/c/${named}?ref=${hiddenWork}`);
			await said(closed, answer);
			assert.equal(await closed.getByText('kept.png').count(), 0);
			await closed.close();
		}
		const place = await open(theirs, `${origin}/c/?ref=${encodeURIComponent('place:old-oak')}`);
		await said(place, "That place isn't on the map any more.");
		await place.close();
		const lost = await theirs.newPage();
		await lost.goto(`${origin}/c/${art}?ref=nothing-we-know`);
		await lost.getByRole('heading', { name: 'This page wandered off.', exact: true }).waitFor();
		await lost.close();
	});

	await step('on a phone everything is big enough for a finger, in every language, and nothing sticks out', async () => {
		// Enough works for the row of the newest ones above the others.
		const [{ album, attachment_url }] = await entries(art);
		for (const name of ['dune.png', 'fjord.png', 'grove.png']) await call(`/albums/${album}/items`, 'POST', { attachmentUrl: attachment_url, attachmentName: name, attachmentMime: 'image/png' }, mira);
		for (const language of ['th', 'es', 'en']) {
			const context = await app.phone(mira, language);
			const phone = await open(context);
			await openRoom(phone, 'art');
			await phone.locator('.gallery-recent .work__by').first().waitFor();
			// What lies outside the screen may never load, so this waits for what is in sight.
			await phone.waitForFunction(() => [...document.querySelectorAll('.gallery-content img')].every((image) => {
				const { top, left } = image.getBoundingClientRect();
				return image.complete || top > innerHeight || left > innerWidth;
			}));
			await picture(phone, `phone-${language}`);
			assert.ok(await phone.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${language}: nothing sticks out`);
			assert.deepEqual(await tooSmall(phone, '.gallery-channel'), [], language);
			assert.ok(await phone.locator('.strip').evaluate((strip) => strip.scrollHeight <= strip.clientHeight), 'the newest works only scroll sideways');
			await phone.locator('.works .gallery-card[data-work]').last().tap();
			await viewer(phone).waitFor();
			await picture(phone, `phone-viewer-${language}`);
			assert.deepEqual(await tooSmall(phone, '.viewer'), [], `${language}: the viewer`);
			if (language !== 'en') {
				await phone.locator('.viewer__acts button').last().tap();
				await phone.route('**/api/upload/resumable/init', () => {});
				await add(phone, [['far.png', paintings[5]], ['sources.zip', Buffer.from('PK')], ['near.png', paintings[6]]]);
				await phone.locator('.gallery-sending').waitFor();
				assert.ok(await phone.locator('.gallery-sending').evaluate((line) => { const { left, top } = line.getBoundingClientRect(); return line.contains(document.elementFromPoint(left + 4, top + 4)); }), 'also for somebody who scrolled down');
				assert.deepEqual(await tooSmall(phone, '.gallery-told'), [], `${language}: Stop takes a thumb`);
				await picture(phone, `phone-uploading-${language}`);
				assert.ok(await phone.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${language}: nor while it uploads`);
				await context.close();
				continue;
			}

			await closeViewer(phone);
			await card(phone, 'cliff.png').tap();
			const dot = viewer(phone).locator('button.marker').first();
			await dot.waitFor();
			assert.ok(await dot.evaluate((node) => {
				const { x, y, width, height } = node.getBoundingClientRect();
				return [[-20, 0], [20, 0], [0, -20], [0, 20]].every(([right, down]) => document.elementFromPoint(x + width / 2 + right, y + height / 2 + down) === node);
			}), 'a dot takes a finger that lands beside it');
			await closeViewer(phone);
			await dots(phone, 'beach.png').tap();
			await row(phone, 'Remove from gallery').waitFor();
			await picture(phone, 'phone-menu');
			await row(phone, 'Edit title and caption').tap();
			await phone.getByRole('dialog', { name: 'Edit title and caption' }).waitFor();
			await picture(phone, 'phone-words');
			assert.deepEqual(await tooSmall(phone, '.w-dialog'), [], 'the words');
			await phone.getByRole('dialog').getByRole('button', { name: 'Cancel', exact: true }).tap();
			await dots(phone, 'beach.png').tap();
			await row(phone, 'Remove from gallery').tap();
			await question(phone).getByRole('button', { name: 'Remove from gallery', exact: true }).tap();
			await card(phone, 'beach.png').waitFor({ state: 'detached' });
			await card(page, 'wall.png').waitFor();
			assert.ok(!(await works(art)).includes('beach.png'));
			await context.close();
		}
	});

	assert.deepEqual(errors, []);
	console.log('gallery tidying: all steps passed');
} finally {
	await app.stop();
}
