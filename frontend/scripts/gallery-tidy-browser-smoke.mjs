// Tidying a gallery, in the real app against an empty server of its own, with made-up people:
// a wrong upload is taken out and leaves everybody else's page too, a comment with a typo is deleted,
// files a gallery cannot show and files that did not get through are named, a copied link opens the very
// work it names (in a new tab, pressed in chat, in a Project), and nothing opens by itself afterwards.
// Run from frontend, after a static build: node scripts/gallery-tidy-browser-smoke.mjs
// WABI_SMOKE_SCREENSHOTS=<folder> keeps pictures of the screen there.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium } from 'playwright';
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
const register = (username) => call('/auth/register', 'POST', { username, password: 'Disposable-Tidy-2026!' });
async function room(name, channel_type, owner, ...others) {
	const made = await call('/channels', 'POST', { name, channel_type }, owner);
	const id = made.id ?? made.channel.id;
	for (const person of others) await call(`/channels/${id}/join`, 'POST', undefined, person);
	return id;
}

const browser = await chromium.launch({ headless: process.env.WABI_SMOKE_HEADLESS === '1', executablePath: process.env.WABI_SMOKE_CHROMIUM_PATH });
const errors = [];
let shots = 0;
const folder = process.env.WABI_SMOKE_SCREENSHOTS;
if (folder) await mkdir(folder, { recursive: true });
const picture = async (page, name) => {
	if (!folder) return;
	await page.waitForTimeout(400); // whatever fades in is there by then
	await page.screenshot({ path: `${folder}/gallery-tidy-${String(++shots).padStart(2, '0')}-${name}.png` });
};
/** Pictures with something to see in them: a sky, hills and a sun in other colours each time. */
async function paint(count) {
	const page = await browser.newPage();
	const data = await page.evaluate((count) => Array.from({ length: count }, (_, n) => {
		const canvas = Object.assign(document.createElement('canvas'), { width: n % 3 === 1 ? 480 : 960, height: 640 });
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
	}), count);
	await page.close();
	return data.map((one) => Buffer.from(one, 'base64'));
}
/** A browser of its own for one person; every page of it is signed in. */
async function device(person, more = {}) {
	const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, permissions: ['clipboard-read', 'clipboard-write'], ...more });
	context.setDefaultTimeout(20_000);
	context.on('page', (page) => page.on('pageerror', (error) => errors.push(error.stack ?? error.message)));
	await context.addInitScript(({ origin, person }) => {
		if (location.origin !== origin) return;
		const scope = encodeURIComponent(origin);
		sessionStorage.setItem(`wabi_auth_token:${scope}`, person.accessToken);
		localStorage.setItem(`wabi_username:${scope}`, person.user.username);
		localStorage.setItem(`wabi_db_user_id:${scope}`, String(person.user.id));
		localStorage.setItem('notificationsEnabled', 'false');
	}, { origin, person });
	return context;
}
async function open(context, address = origin) {
	const page = await context.newPage();
	await page.goto(address);
	await waitForAppShell(page);
	return page;
}
async function openRoom(page, name) {
	const channels = page.locator('.mobile-bottom-nav .mnav-tab[data-nav="channels"]');
	if (await channels.isVisible()) await channels.click();
	await page.getByRole('button', { name: new RegExp(`\\b${name}\\b`) }).first().click();
}
const viewer = (page) => page.locator('.viewer');
const work = (page, name) => page.locator(`.works .work:has(.gallery-card[aria-label="Open ${name}"])`);
const card = (page, name) => page.locator(`.gallery-card[aria-label="Open ${name}"]`);
const dots = (page, name) => work(page, name).getByRole('button', { name: `Actions for ${name}`, exact: true });
const row = (page, name) => page.getByRole('menuitem', { name, exact: true });
const rows = (page) => page.getByRole('menuitem').allTextContents().then((all) => all.map((text) => text.trim()));
const question = (page) => page.getByRole('alertdialog');
const said = (page, text) => page.locator('.w-toast__msg', { hasText: text }).waitFor();
const add = (page, files) => page.locator('.gallery-channel input[type=file]').setInputFiles(files.map(([name, buffer]) => ({ name, mimeType: name.endsWith('.png') ? 'image/png' : 'application/octet-stream', buffer })));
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
const step = async (name, run) => { await run(); console.log(`ok  ${name}`); };

try {
	const [mira, jonas] = [await register('mira'), await register('jonas')];
	const lounge = await room('lounge', 'text', mira, jonas);
	const art = await room('art', 'gallery', mira, jonas);
	const mural = await room('mural', 'planning', mira, jonas);
	const board = await room('board', 'forum', mira, jonas);
	const paintings = await paint(9);
	const works = async (id) => {
		const names = [];
		for (const album of (await call(`/albums?scopeType=channel&scopeId=${id}`, 'GET', undefined, mira)).albums)
			names.push(...(await call(`/albums/${album.id}/items`, 'GET', undefined, mira)).items.map((item) => item.attachment_name));
		return names.sort();
	};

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
		assert.deepEqual(await rows(page), ['Share to a channel', 'Copy link', 'Copy reference', 'Mark as spoiler', 'Remove from gallery']);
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

	await step('a right-click opens the same menu where it was, and who may not remove is not offered it', async () => {
		const box = await card(other, 'cliff.png').boundingBox();
		await card(other, 'cliff.png').click({ button: 'right', position: { x: 60, y: 40 } });
		await row(other, 'Copy link').waitFor();
		assert.deepEqual(await rows(other), ['Share to a channel', 'Copy link', 'Copy reference']);
		const menu = await other.getByRole('menu').boundingBox();
		assert.ok(Math.abs(menu.x - box.x - 60) < 12 && Math.abs(menu.y - box.y - 40) < 12, `the menu is at the pointer: ${JSON.stringify({ box, menu })}`);
		await other.keyboard.press('Escape');
		await other.getByRole('menu').waitFor({ state: 'detached' });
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

	await step('a comment of one’s own can be deleted, somebody else’s cannot', async () => {
		await card(page, 'cliff.png').click();
		await comment(page, 'The light is right');
		await card(other, 'cliff.png').click();
		await viewer(other).locator('.lightbox-feedback-comment', { hasText: 'The light is right' }).waitFor();
		await comment(other, 'Move the hree', 260, 160);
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
		let online = false;
		await page.route('**/api/upload/resumable/init', (route) => (online || !route.request().postData().includes('beach.png') ? route.continue() : route.abort()));
		await add(page, [['fields.png', paintings[5]], ['sources.zip', Buffer.from('PK')], ['beach.png', paintings[6]], ['song.mp3', Buffer.from('ID3')]]);
		const left = page.locator('.gallery-skipped'), missed = page.locator('.gallery-missed');
		await left.getByText('sources.zip, song.mp3', { exact: true }).waitFor();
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

	let link = '';
	await step('a copied link opens that work in a new tab, also for somebody else and with an old one', async () => {
		await dots(page, 'harbour.png').click();
		await row(page, 'Copy link').click();
		await said(page, 'Link copied.');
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

	await step('the link works where the browser gives a page no clipboard', async () => {
		const plain = await device(mira);
		await plain.addInitScript(() => Object.defineProperty(Navigator.prototype, 'clipboard', { get: () => undefined }));
		const tab = await open(plain);
		await openRoom(tab, 'art');
		await card(tab, 'beach.png').click();
		await viewer(tab).getByRole('button', { name: 'More actions', exact: true }).click();
		await row(tab, 'Copy link').click();
		await said(tab, 'Link copied.');
		await closeViewer(tab);
		await tab.locator('.gallery-search input').focus();
		await tab.keyboard.press('ControlOrMeta+v');
		assert.match(await tab.locator('.gallery-search input').inputValue(), new RegExp(`/c/${art}\\?ref=gallery_work`));
		await plain.close();
	});

	await step('pressed in chat, a copied link opens here; a post’s link opens the post', async () => {
		const started = await call(`/forum/${board}/threads`, 'POST', { title: 'Where to hang it', body: 'By the door?' }, mira);
		const post = started.post_id;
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
	});

	await step('a link to a removed work, and one into a room that is closed to this person, say so', async () => {
		const [id] = await call(`/albums?scopeType=channel&scopeId=${art}`, 'GET', undefined, mira).then(async ({ albums }) => {
			const { items } = await call(`/albums/${albums[0].id}/items`, 'GET', undefined, mira);
			const gone = items.find((item) => item.attachment_name === 'harbour.png');
			await call(`/albums/${albums[0].id}/items/${gone.id}`, 'DELETE', undefined, mira);
			return [gone.id];
		});
		assert.ok(link.includes(id));
		const tab = await open(theirs, link);
		await said(tab, "Couldn't find that work. It was probably removed.");
		await card(tab, 'beach.png').waitFor();
		assert.equal(await viewer(tab).count(), 0);
		await picture(tab, 'link-gone');
		await tab.close();
		const closed = await open(theirs, link.replace(art, 'ch_zz'));
		await said(closed, 'You cannot open the room this link points to.');
		await closed.close();
		const lost = await theirs.newPage();
		await lost.goto(`${origin}/c/${art}?ref=nothing-we-know`);
		await lost.getByRole('heading', { name: 'This page wandered off.', exact: true }).waitFor();
		await lost.close();
	});

	await step('on a phone the dots are big enough for a finger and nothing sticks out', async () => {
		const phone = await open(await device(mira, { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 }));
		await openRoom(phone, 'art');
		await card(phone, 'beach.png').waitFor();
		const size = await dots(phone, 'beach.png').boundingBox();
		assert.ok(size.width >= 44 && size.height >= 44, JSON.stringify(size));
		assert.ok(await phone.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'nothing sticks out');
		await picture(phone, 'phone');
		await dots(phone, 'beach.png').tap();
		await row(phone, 'Remove from gallery').waitFor();
		await picture(phone, 'phone-menu');
		await row(phone, 'Remove from gallery').tap();
		await question(phone).getByRole('button', { name: 'Remove from gallery', exact: true }).tap();
		await card(phone, 'beach.png').waitFor({ state: 'detached' });
		await card(page, 'wall.png').waitFor();
		assert.ok(!(await works(art)).includes('beach.png'));
	});

	assert.deepEqual(errors, []);
	console.log('gallery tidying: all steps passed');
} finally {
	await browser.close();
	await stop();
}
