// A shader made as a graph, in the real app on an empty server of its own: it plays, the graph opens big with the
// sliders in their boxes, a slider turned there changes the picture, and a graph that can't play shows all the same.
// Run from frontend, after a static build: node scripts/shader-graph-browser-smoke.mjs
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright';
import { pictureRooms } from './picture-rooms.mjs';

const rooms = await pictureRooms(chromium, 'shader-graph', ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'], { shaders: true });
const { register, room, device, open, openRoom, picture, step, changes, tooSmall, errors } = rooms;
const graph = (name) => readFile(new URL(`./fixtures/shaders/${name}`, import.meta.url), 'utf8');
const file = (name, text) => ({ name, mimeType: '', buffer: Buffer.from(text) });
const stage = (card, is) => card.locator(`[data-shader-stage="${is}"]`);
const button = (on, name) => on.getByRole('button', { name, exact: true });
const canvas = (card) => card.locator('.stage').screenshot();
const boxOf = (big, title) => big.locator('[data-box]').filter({ has: big.page().locator('.head', { hasText: new RegExp(`^${title}$`) }) });

async function post(page, files) {
	const before = await page.locator('.chat-container .shader').count();
	await page.locator('.chat-container input[type=file][hidden]:not([data-media-input])').setInputFiles(files);
	await page.locator('.chat-container .staged-file__name').first().waitFor();
	await page.locator('.chat-container [contenteditable=true], .chat-container textarea').first().press('Enter');
	await page.locator('.chat-container .staged-file__name').first().waitFor({ state: 'detached' });
	// Not the last one: on a busy machine that is still the one before.
	const card = page.locator('.chat-container .shader').nth(before);
	await card.scrollIntoViewIfNeeded();
	return card;
}
async function openBig(page, card, words = 'Show the graph') {
	// A card that just failed gets shorter and the list settles. Nobody is as quick as this check, so it waits for that.
	for (let was = NaN, y = -1; was !== y;) { was = y; await page.waitForTimeout(400); ({ y } = await button(card, words).boundingBox()); }
	await button(card, words).click();
	const big = page.locator('.viewer .shader--big');
	await big.locator('[data-box]').first().waitFor();
	return big;
}
const close = async (page, big) => { await page.keyboard.press('Escape'); await big.waitFor({ state: 'detached' }); };

try {
	const mira = await register('mira');
	await room('talk', 'text', mira);
	const page = await open(await device(mira));
	await openRoom(page, 'talk');
	let lamp;

	await step('a graph plays with one press, and its sliders are there', async () => {
		lamp = await post(page, [file('lava-lamp.tres', await graph('lava-lamp.tres'))]);
		await lamp.locator('.start').click();
		await stage(lamp, 'on').waitFor();
		await page.waitForTimeout(1200);
		assert.equal(await lamp.getByRole('slider', { name: 'Heat', exact: true }).count(), 1);
		await picture(page, 'card');
	});
	await step('it opens big with its boxes, and a slider in one of them turns the picture', async () => {
		const big = await openBig(page, lamp);
		await stage(big, 'on').waitFor();
		await page.waitForTimeout(1500);
		await picture(page, 'graph');
		await button(big, 'Pause').click();
		await page.waitForTimeout(1500);
		const before = await canvas(big), heat = boxOf(big, 'heat').getByRole('slider');
		await heat.fill('0.4');
		assert.ok(await changes(before, () => canvas(big)), 'the picture changed');
		const field = big.locator('[data-shader-graph]'), at = await field.boundingBox(), one = boxOf(big, 'heat'), was = await one.boundingBox();
		await page.mouse.move(at.x + at.width / 2, at.y + 30);
		await page.mouse.down();
		await page.mouse.move(at.x + at.width / 2 + 60, at.y + 70, { steps: 4 });
		await page.mouse.up();
		const moved = await one.boundingBox();
		assert.ok(Math.abs(moved.x - was.x - 60) < 2 && Math.abs(moved.y - was.y - 40) < 2, 'dragging moved it');
		await page.mouse.move(at.x + at.width / 2, at.y + at.height / 2);
		await page.mouse.wheel(0, -500);
		await page.waitForTimeout(300);
		assert.ok((await one.boundingBox()).width > moved.width * 1.2, 'the wheel brings it closer');
		await picture(page, 'closer');
		await close(page, big);
	});
	await step('one for a 3D thing has a part for its corners too', async () => {
		const ball = await post(page, [file('wobbly-ball.tres', await graph('wobbly-ball.tres'))]);
		await ball.locator('.start').click();
		await stage(ball, 'on').waitFor();
		const big = await openBig(page, ball);
		await stage(big, 'on').waitFor();
		await page.waitForTimeout(1500);
		await picture(page, 'ball');
		await button(big, 'Vertex').click();
		await boxOf(big, 'Expression').waitFor();
		await picture(page, 'vertex');
		await close(page, big);
	});
	await step('a box that Wabi does not know is named, and the graph shows', async () => {
		const strange = (await graph('lava-lamp.tres')).replaceAll('VisualShaderNodeStep', 'VisualShaderNodeSomethingNew');
		const card = await post(page, [file('strange.tres', strange)]);
		await card.locator('.start').click();
		await stage(card, 'failed').waitFor();
		assert.match(await card.locator('.word').innerText(), /“Something New”/);
		const big = await openBig(page, card);
		await page.waitForTimeout(600);
		await picture(page, 'strange');
		await close(page, big);
	});
	await step('on a phone the picture stands above the boxes', async () => {
		const phone = await open(await rooms.phone(mira, 'th'));
		await openRoom(phone, 'talk');
		const card = phone.locator('.chat-container .shader').first();
		await card.scrollIntoViewIfNeeded();
		await card.locator('.start').click();
		await stage(card, 'on').waitFor();
		await phone.waitForTimeout(600);
		await picture(phone, 'phone-card');
		const big = await openBig(phone, card, 'ดูกราฟ');
		await stage(big, 'on').waitFor();
		await phone.waitForTimeout(1200);
		await picture(phone, 'phone');
		assert.deepEqual(await tooSmall(phone, '.viewer .acts, .viewer .close, .viewer .parts'), []);
		await button(big, 'กราฟ').click();
		await phone.waitForTimeout(600);
		await picture(phone, 'phone-sliders');
	});
	assert.deepEqual(errors, [], 'no errors in the page');
	console.log('all right');
} finally {
	await rooms.stop();
}
