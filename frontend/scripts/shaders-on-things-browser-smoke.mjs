// The same shader on a ball, a plane, a cube and on models, in the real app on an empty server of its own: what
// there is to pick, that no model is fetched before somebody picks it, that covered ones are not named, and that
// a thing is turned by hand and by keys.
// Run from frontend, after a static build: node scripts/shaders-on-things-browser-smoke.mjs
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright';
import { ringGlb, vaseObj } from './fixtures/shaders/models.mjs';
import { pictureRooms } from './picture-rooms.mjs';

const rooms = await pictureRooms(chromium, 'shader-things', ['--use-angle=swiftshader', '--enable-unsafe-swiftshader']);
const { register, call, room, device, open, openRoom, picture, step, tooSmall, errors } = rooms;
const file = async (name) => ({ name, mimeType: '', buffer: await readFile(new URL(`./fixtures/shaders/${name}`, import.meta.url)) });
const stage = (card, is) => card.locator(`[data-shader-stage="${is}"]`);
const button = (on, name) => on.getByRole('button', { name, exact: true });
const canvas = (card) => card.locator('.stage').screenshot();
/** While it stands still it may grow to its size yet. Gives the picture that stays. */
async function rests(page, card) {
	for (let tries = 0, last; tries < 20; tries++) {
		const now = await canvas(card);
		if (last?.equals(now)) return now;
		last = now;
		await page.waitForTimeout(500);
	}
	throw new Error('it goes on moving');
}

/** Waits until it stands in the room: a file picked while another one is still going up keeps that one's cover. */
async function post(page, files, spoiler = false) {
	const posts = page.locator('.chat-container [data-message-id]'), before = await posts.count();
	await page.locator('.chat-container input[type=file][hidden]:not([data-media-input])').setInputFiles(files);
	await page.locator('.chat-container .staged-file__name').first().waitFor();
	if (spoiler) await page.locator('.chat-container .staged-option').filter({ hasText: /spoiler/i }).first().click();
	await page.locator('.chat-container [contenteditable=true], .chat-container textarea').first().press('Enter');
	await page.locator('.chat-container .staged-file__name').first().waitFor({ state: 'detached' });
	await posts.nth(before).waitFor();
	await page.locator('.chat-container .composer__progress').waitFor({ state: 'detached' });
}
/** What there is to lie on, group by group. */
async function choices(page, card, label = 'Shown on') {
	await card.getByRole('button', { name: new RegExp(`^${label}: `) }).click();
	const menu = page.getByRole('menu').last();
	await menu.waitFor();
	const all = await menu.getByRole('menuitemradio').allInnerTexts();
	return { all: all.map((one) => one.trim()), menu };
}
async function lay(page, card, name) {
	const { menu } = await choices(page, card);
	await menu.getByRole('menuitemradio', { name, exact: true }).click();
	await stage(card, 'on').waitFor();
	await page.waitForTimeout(900);
}

try {
	const [mira, jonas] = [await register('mira'), await register('jonas')];
	await room('talk', 'text', mira, jonas);
	const art = await room('art', 'gallery', mira, jonas);
	const page = await open(await device(mira)), fetched = [];
	page.on('request', (request) => fetched.push(new URL(request.url()).pathname));
	await openRoom(page, 'talk');
	let jelly;

	await step('a file for 3D things plays on a ball', async () => {
		await post(page, [{ name: 'hidden-vase.obj', mimeType: '', buffer: vaseObj() }], true);
		await post(page, [{ name: 'vase.obj', mimeType: '', buffer: vaseObj() }]);
		await post(page, [await file('jelly.gdshader'), { name: 'ring.glb', mimeType: 'model/gltf-binary', buffer: ringGlb() }]);
		jelly = page.locator('.chat-container .shader').last();
		await jelly.scrollIntoViewIfNeeded();
		await jelly.locator('.start').click();
		await stage(jelly, 'on').waitFor();
		await page.waitForTimeout(900);
		await jelly.evaluate((node) => node.scrollIntoView({ block: 'center' }));
		await picture(page, 'ball');
	});
	await step('it offers our things, the models of its message and of the room, and no covered one', async () => {
		const { all } = await choices(page, jelly);
		assert.deepEqual(all, ['Ball', 'Plane', 'Cube', 'ring.glb', 'vase.obj']);
		await picture(page, 'choices');
		await page.keyboard.press('Escape');
	});
	await step('a model is fetched when somebody picks it, and the shader lies on it', async () => {
		await button(jelly, 'Pause').click();
		const ball = await rests(page, jelly);
		fetched.length = 0;
		await lay(page, jelly, 'ring.glb');
		assert.equal(fetched.filter((path) => /\.glb$/.test(path)).length, 1, `its file came once: ${fetched}`);
		assert.ok(!ball.equals(await canvas(jelly)), 'it looks different');
		await picture(page, 'model');
		await lay(page, jelly, 'vase.obj');
		await picture(page, 'room-model');
	});
	await step('dragging and the arrow keys turn it', async () => {
		await lay(page, jelly, 'Cube');
		await button(jelly, 'Pause').click();
		const before = await rests(page, jelly), at = await jelly.locator('.stage').boundingBox();
		await page.mouse.move(at.x + at.width / 2, at.y + at.height / 2);
		await page.mouse.down();
		await page.mouse.move(at.x + at.width / 2 + 90, at.y + at.height / 2 + 20, { steps: 5 });
		await page.mouse.up();
		await page.waitForTimeout(300);
		const dragged = await rests(page, jelly);
		assert.ok(!before.equals(dragged), 'the mouse turned it');
		await jelly.locator('.stage').focus();
		await page.keyboard.press('ArrowLeft');
		await page.waitForTimeout(300);
		assert.ok(!dragged.equals(await rests(page, jelly)), 'the arrow turned it');
	});
	await step('a flat file goes onto a cube and back', async () => {
		await post(page, [await file('water.gdshader')]);
		const water = page.locator('.chat-container .shader').last();
		await water.scrollIntoViewIfNeeded();
		await water.locator('.start').click();
		await stage(water, 'on').waitFor();
		assert.deepEqual((await choices(page, water)).all, ['Flat', 'Ball', 'Plane', 'Cube', 'ring.glb', 'vase.obj']);
		await page.keyboard.press('Escape');
		await lay(page, water, 'Cube');
		await water.evaluate((node) => node.scrollIntoView({ block: 'center' }));
		await picture(page, 'flat-on-cube');
		await button(water, 'Open big').click();
		const big = page.locator('.viewer .shader--big');
		await stage(big, 'on').waitFor();
		await page.waitForTimeout(1500);
		assert.ok(await big.getByRole('button', { name: 'Shown on: Cube' }).count(), 'the big one shows the same thing');
		const near = await canvas(big), at = await big.locator('.stage').boundingBox();
		await page.mouse.move(at.x + at.width / 2, at.y + at.height / 2);
		await page.mouse.wheel(0, -400);
		await page.waitForTimeout(500);
		assert.ok(!near.equals(await canvas(big)), 'the wheel brings it nearer');
		await picture(page, 'big');
		await page.keyboard.press('Escape');
		await big.waitFor({ state: 'detached' });
		await lay(page, water, 'Flat');
		const { width, height } = await water.locator('.stage').boundingBox();
		assert.ok(Math.abs(width / height - 1) < 0.02, `flat again: ${width} × ${height}`);
	});
	await step('opened big while it is still coming, it plays there', async () => {
		let go;
		const held = new Promise((done) => { go = done; });
		await page.route('**/uploads/**', async (route) => { await held; await route.continue(); });
		await post(page, [await file('flag.gdshader')]);
		const flag = page.locator('.chat-container .shader').last();
		await flag.scrollIntoViewIfNeeded();
		await flag.locator('.start').click();
		await stage(flag, 'coming').waitFor();
		await button(flag, 'Open big').click();
		go();
		const big = page.locator('.viewer .shader--big');
		await stage(big, 'on').waitFor();
		await page.waitForTimeout(2500);
		assert.ok(await button(big, 'Pause').count(), 'it goes on playing there');
		assert.ok(await stage(flag, 'off').count(), 'and the small one waits');
		await page.keyboard.press('Escape');
		await big.waitFor({ state: 'detached' });
		await page.unroute('**/uploads/**');
	});
	await step('a model that is none leaves everything as it was', async () => {
		await post(page, [await file('pond.gdshader'), { name: 'broken.glb', mimeType: 'model/gltf-binary', buffer: Buffer.from('glTF and nothing else') }]);
		const pond = page.locator('.chat-container .shader').last();
		await pond.scrollIntoViewIfNeeded();
		await pond.locator('.start').click();
		await stage(pond, 'on').waitFor();
		assert.ok(await pond.getByRole('button', { name: 'Shown on: Plane' }).count(), 'a pond lies');
		await page.waitForTimeout(900);
		await pond.evaluate((node) => node.scrollIntoView({ block: 'center' }));
		await picture(page, 'pond');
		const { menu } = await choices(page, pond);
		await menu.getByRole('menuitemradio', { name: 'broken.glb', exact: true }).click();
		await page.getByText("Wabi can't read this model").first().waitFor();
		await stage(pond, 'on').waitFor();
		assert.ok(await pond.getByRole('button', { name: 'Shown on: Plane' }).count());
	});
	await step('in the gallery it lies on the models that are there', async () => {
		await openRoom(page, 'art');
		await page.locator('.gallery-channel input[type=file]').setInputFiles([await file('jelly.gdshader'), { name: 'ring.glb', mimeType: 'model/gltf-binary', buffer: ringGlb() }]);
		await page.locator('.works .gallery-card').nth(1).waitFor();
		await page.locator('.works .gallery-card[aria-label="Open jelly.gdshader"]').click();
		const view = page.locator('.viewer .shader');
		await stage(view, 'on').waitFor();
		await lay(page, view, 'ring.glb');
		await picture(page, 'gallery');
		// Somebody covers that model meanwhile: its name and its shape go.
		const [album] = (await call(`/albums?scopeType=channel&scopeId=${art}`, 'GET', undefined, mira)).albums;
		const ring = (await call(`/albums/${album.id}/items`, 'GET', undefined, mira)).items.find((item) => item.attachment_name === 'ring.glb');
		await call(`/albums/${album.id}/items/${ring.id}/spoiler`, 'PUT', { spoiler: true }, mira);
		await view.getByRole('button', { name: 'Shown on: Ball' }).waitFor();
		await stage(view, 'on').waitFor();
		assert.deepEqual((await choices(page, view)).all, ['Ball', 'Plane', 'Cube']);
		await page.keyboard.press('Escape');
		await page.keyboard.press('Escape');
		await page.locator('.viewer').waitFor({ state: 'detached' });
	});
	for (const [language, label] of [['en', 'Shown on'], ['es', 'Mostrar en'], ['th', 'แสดงบน']]) await step(`on a phone (${language})`, async () => {
		const context = await rooms.phone(jonas, language), small = await open(context);
		await openRoom(small, 'talk');
		const card = small.locator('.chat-container .shader').first();
		await card.scrollIntoViewIfNeeded();
		await card.locator('.start').tap();
		await stage(card, 'on').waitFor();
		await card.evaluate((node) => node.scrollIntoView({ block: 'center' }));
		await small.waitForTimeout(900);
		await picture(small, `phone-${language}`);
		assert.deepEqual(await tooSmall(small, '.shader'), []);
		await choices(small, card, label);
		await picture(small, `phone-choices-${language}`);
		await small.keyboard.press('Escape');
		await card.locator('.acts button').last().tap();
		await small.locator('.viewer [data-shader-stage="on"]').waitFor();
		await small.waitForTimeout(900);
		await picture(small, `phone-big-${language}`);
		const rows = await small.locator('.viewer .on, .viewer .knob').evaluateAll((all) => all.map((row) => row.getBoundingClientRect()).map(({ top, bottom }) => [top, bottom]));
		const chosen = await small.locator('.viewer .on button').boundingBox();
		assert.ok(chosen.y + chosen.height <= rows[1][0] + 1, `no row lies on another: ${chosen.y + chosen.height}, ${rows[1][0]}`);
		assert.deepEqual(await tooSmall(small, '.viewer'), []);
		assert.ok(await small.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'nothing hangs over the edge');
		await context.close();
	});
	assert.deepEqual(errors, [], 'no errors in the page');
	console.log('all right');
} finally {
	await rooms.stop();
}
