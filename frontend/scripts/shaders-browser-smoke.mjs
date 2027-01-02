// Shaders that somebody posts, in the real app on an empty server of its own: in a chat and in a gallery they
// play after a press and never before, only one at a time, and their sliders turn what is seen. A file with a
// mistake names its line, one that is too heavy lets go, and with less motion it stays a still picture.
// Run from frontend, after a static build: node scripts/shaders-browser-smoke.mjs
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright';
import { pictureRooms } from './picture-rooms.mjs';

const rooms = await pictureRooms(chromium, 'shaders', ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'], { shaders: true });
const { register, room, paint, device, open, openRoom, picture, step, changes, tooSmall, errors } = rooms;
const file = async (name) => ({ name, mimeType: '', buffer: await readFile(new URL(`./fixtures/shaders/${name}`, import.meta.url)) });
const made = (name, text) => ({ name, mimeType: '', buffer: Buffer.from(text) });
const heavy = (rounds) => `precision highp float; uniform float glow; uniform vec2 u_resolution;
void main() { float a = gl_FragCoord.x; for (int i = 0; i < ${rounds}; i++) { a = sin(a * 1.1 + glow) + cos(a + float(i)); } gl_FragColor = vec4(fract(a), 0.0, 0.0, 1.0); }`;
const stage = (card, is) => card.locator(`[data-shader-stage="${is}"]`);
const button = (on, name) => on.getByRole('button', { name, exact: true });
const slider = (on, name) => on.getByRole('slider', { name, exact: true });

/** Posts files in the chat that is open, as people do, and gives the newest shader in it. */
async function post(page, files) {
	const before = await page.locator('.chat-container .shader').count();
	await page.locator('.chat-container input[type=file][hidden]:not([data-media-input])').setInputFiles(files);
	await page.locator('.chat-container .staged-file__name').first().waitFor();
	await page.locator('.chat-container [contenteditable=true], .chat-container textarea').first().press('Enter');
	const card = page.locator('.chat-container .shader').nth(before);
	await card.waitFor();
	return card;
}
async function play(card) {
	await card.scrollIntoViewIfNeeded();
	await button(card, 'Play').or(card.locator('.start')).first().click();
	await stage(card, 'on').waitFor();
}
/** Whether what it shows is another picture after a while. On a busy machine that can take a few looks. */
async function moves(page, card) {
	const shot = () => card.locator('.stage').screenshot();
	const before = await shot();
	return changes(before, shot);
}
/** It may still grow to its size; then it stays as it is. Gives the picture that stays. */
async function rests(page, card) {
	const seen = [];
	for (let tries = 0, last; tries < 40; tries++) {
		const now = await card.locator('.stage').screenshot();
		if (last?.equals(now)) return now;
		seen.push(`${last ? (await apart(page, last, now)).toFixed(3) : '-'} at ${await card.locator('canvas').first().evaluate((one) => one.width)}`);
		last = now;
		await page.waitForTimeout(700);
	}
	throw new Error(`it goes on moving: ${seen.join(', ')}`);
}
/** From now on the card is never slow, and what lands on the page takes that many milliseconds, as when the page or another program
 * keeps the computer busy; what is drawn aside is there at once. So the rule is on trial and not this machine. With `null` all is as it was. */
const frames = (page, late) => page.evaluate((late) => {
	const gl = WebGL2RenderingContext.prototype;
	globalThis.asItWas ??= { drawArrays: gl.drawArrays, fenceSync: gl.fenceSync, clientWaitSync: gl.clientWaitSync };
	const { drawArrays, fenceSync } = Object.assign(gl, globalThis.asItWas), there = new WeakMap();
	globalThis.__wabiShaderPatience = late === null ? 30 : 1;
	if (late === null) return;
	let onPage = false;
	gl.drawArrays = function (...all) { onPage = this.getParameter(this.FRAMEBUFFER_BINDING) === null; return drawArrays.apply(this, all); };
	gl.fenceSync = function (...all) { const fence = fenceSync.apply(this, all); there.set(fence, performance.now() + (onPage ? late : 0)); return fence; };
	gl.clientWaitSync = function (fence) { return performance.now() < (there.get(fence) ?? 0) ? this.TIMEOUT_EXPIRED : this.ALREADY_SIGNALED; };
}, late);
/** How far two pictures are apart, whatever size they were drawn in: 0 is the same. */
const apart = (page, one, two) => page.evaluate(async (pictures) => {
	const [a, b] = await Promise.all(pictures.map(async (data) => {
		const pen = Object.assign(document.createElement('canvas'), { width: 32, height: 18 }).getContext('2d');
		pen.drawImage(await createImageBitmap(await (await fetch(`data:image/png;base64,${data}`)).blob(), { resizeWidth: 32, resizeHeight: 18, resizeQuality: 'high' }), 0, 0);
		return pen.getImageData(0, 0, 32, 18).data;
	}));
	return a.reduce((sum, value, at) => sum + Math.abs(value - b[at]), 0) / a.length;
}, [one.toString('base64'), two.toString('base64')]);

try {
	const [mira, jonas] = [await register('mira'), await register('jonas')];
	await room('talk', 'text', mira, jonas);
	await room('art', 'gallery', mira, jonas);
	const [hills] = await paint(1);
	const mine = await device(mira), page = await open(mine);
	const fetched = [];
	page.on('console', (line) => { if (line.text().startsWith('[shader]')) console.log(`    ${line.text()}`); });
	page.on('request', (request) => fetched.push(new URL(request.url()).pathname));
	await openRoom(page, 'talk');
	let fire, flag;

	await step('a posted shader waits for a press, and nothing of it is fetched before', async () => {
		fetched.length = 0;
		fire = await post(page, [await file('fire.glsl')]);
		await page.waitForTimeout(600);
		await stage(fire, 'off').waitFor();
		assert.deepEqual(fetched.filter((path) => path.startsWith('/uploads/')), [], 'its file was not fetched');
		assert.equal(await fire.getByRole('slider').count(), 0);
		await picture(page, 'waits');
	});
	await step('one press plays it', async () => {
		await play(fire);
		assert.ok(await moves(page, fire), 'it moves');
		assert.deepEqual(await fire.locator('.knob__name').allInnerTexts(), ['Height', 'Wildness', 'Flame color']);
	});
	await step('a slider turns it, and all goes back to the start', async () => {
		await button(fire, 'Pause').click();
		const before = await rests(page, fire);
		await slider(fire, 'Height').fill('1');
		await changes(before, () => fire.locator('.stage').screenshot());
		const turned = await apart(page, before, await rests(page, fire));
		assert.ok(turned > 2, `turned while it stands still: ${turned}`);
		await button(fire, 'Copy the values').click();
		assert.equal(await page.evaluate(() => navigator.clipboard.readText()), 'height = 1.0\nwildness = 0.5\nflame_color = vec3(1.0, 0.42, 0.08)');
		await button(fire, 'Back to the start').click();
		assert.equal(await slider(fire, 'Height').inputValue(), '0.5');
		let back = Infinity;
		for (let tries = 0; tries < 40 && back >= 1; tries++) back = await apart(page, before, await rests(page, fire));
		assert.ok(back < 1, `as it was: ${back}`);
		assert.ok(await button(fire, 'Back to the start').isDisabled());
		await button(fire, 'Play').click();
	});
	await step('the picture of the same message goes onto the flag, and the other one stops', async () => {
		flag = await post(page, [await file('flag.gdshader'), { name: 'hills.png', mimeType: 'image/png', buffer: hills }]);
		await play(flag);
		await stage(fire, 'off').waitFor();
		assert.ok(await fire.locator('.still canvas').count(), 'its last picture stays');
		const { width, height } = await flag.locator('.stage').boundingBox();
		assert.ok(Math.abs(width / height - 960 / 640) < 0.02, `it has the shape of the picture: ${width} × ${height}`);
		assert.ok(await moves(page, flag), 'it waves');
		await picture(page, 'flag');
	});
	/** How often something is drawn in 0.7 s. */
	const ticks = () => page.evaluate(() => new Promise((done) => {
		let drawn = 0;
		const real = WebGL2RenderingContext.prototype.drawArrays;
		WebGL2RenderingContext.prototype.drawArrays = function (...all) { drawn += 1; return real.apply(this, all); };
		setTimeout(() => { WebGL2RenderingContext.prototype.drawArrays = real; done(drawn); }, 700);
	}));
	await step('out of sight it rests, and goes on when it comes back', async () => {
		// On a busy machine without a graphics card one frame can take longer than that.
		const draws = async () => { const seen = []; for (let tries = 0; tries < 40; tries++) { seen.push(await ticks()); if (seen.at(-1) > 0) return seen.join(', '); } return ''; };
		const first = await draws();
		assert.ok(first, 'it draws while it is seen');
		console.log(`    frames in 0.7 s: ${first}`);
		await flag.evaluate((node) => { node.style.visibility = 'visible'; node.closest('.chat-container').style.display = 'none'; });
		// The browser says so with one of its next pictures, and a busy machine makes few of them.
		for (let tries = 0; tries < 20 && await ticks(); tries++);
		assert.equal(await ticks(), 0, 'nothing is drawn while nobody sees it');
		await flag.evaluate((node) => { node.closest('.chat-container').style.display = ''; });
		await page.waitForTimeout(300);
		assert.ok(await draws(), 'it goes on');
	});
	await step('big, with the same values, and Esc brings the page back', async () => {
		await slider(flag, 'Wind').fill('0.3');
		await button(flag, 'Open big').click();
		const big = page.locator('.viewer .shader--big');
		await stage(big, 'on').waitFor();
		assert.equal(await slider(big, 'Wind').inputValue(), '0.3');
		const { width, height } = await big.locator('.stage').boundingBox();
		assert.ok(width > 700 && height > 500, `it is big: ${width} × ${height}`);
		assert.ok(await moves(page, big), 'it moves');
		await picture(page, 'big');
		await page.keyboard.press('Escape');
		await big.waitFor({ state: 'detached' });
	});
	await step('a mistake names its line and shows it in the text', async () => {
		const broken = await post(page, [made('broken.gdshader', (await file('water.gdshader')).buffer.toString().replace('far * 0.3)', 'faraway * 0.3)'))]);
		await broken.scrollIntoViewIfNeeded();
		await broken.locator('.start').click();
		await stage(broken, 'failed').waitFor();
		assert.match(await broken.getByRole('alert').innerText(), /Wabi doesn't know the word faraway\s+Line 36/);
		assert.match(await broken.locator('mark').innerText(), /faraway/);
		await broken.evaluate((node) => node.scrollIntoView({ block: 'end' }));
		await picture(page, 'mistake');
	});
	await step('it starts small and grows to the size it has on the page', async () => {
		// One that costs next to nothing: without a graphics card the others may rightly stay small.
		const light = await post(page, [made('light.frag', 'precision mediump float; uniform vec2 u_resolution; uniform float u_time;\nvoid main() { gl_FragColor = vec4(gl_FragCoord.xy / u_resolution, 0.5 + 0.5 * sin(u_time), 1.0); }')]);
		await frames(page, 2);
		await play(light);
		const grown = await light.locator('canvas').first().elementHandle();
		await page.waitForFunction((one) => one.width > 300, grown, { timeout: 90_000 });
		await frames(page, null);
	});
	await step('a computer that is busy with something else is not its doing: it goes on, and grows', async () => {
		await frames(page, 320);
		const light = page.locator('.chat-container .shader').last(), grown = () => light.locator('canvas').first().evaluate((one) => one.width);
		await light.scrollIntoViewIfNeeded();
		await play(flag);
		await stage(light, 'off').waitFor();
		await play(light);
		await page.waitForTimeout(12_000);
		await stage(light, 'on').waitFor({ timeout: 1000 });
		for (let tries = 0; tries < 60 && (await grown()) <= 300; tries++) await page.waitForTimeout(1000);
		assert.ok((await grown()) > 300, `it grows: ${await grown()}`);
		await frames(page, null);
	});
	await step('a graphics card that went away is asked once more by itself, and then it says so', async () => {
		const card = await post(page, [made('glow.frag', 'precision mediump float; uniform vec2 u_resolution; uniform float u_time; uniform float glow;\nvoid main() { gl_FragColor = vec4(gl_FragCoord.xy / u_resolution, glow * (0.5 + 0.5 * sin(u_time)), 1.0); }')]);
		await play(card);
		await slider(card, 'Glow').fill('0.3');
		const canvas = card.locator('canvas').first(), take = () => canvas.evaluate((one) => one.getContext('webgl2').getExtension('WEBGL_lose_context').loseContext());
		const before = await canvas.elementHandle();
		await card.evaluate((node) => { node.closest('.chat-container').style.display = 'none'; });
		for (let tries = 0; tries < 20 && await ticks(); tries++);
		assert.equal(await ticks(), 0, 'it rests');
		await take();
		await stage(card, 'off').waitFor({ state: 'attached' });
		await page.waitForTimeout(1000);
		assert.equal(await stage(card, 'off').count(), 1, 'it waits until somebody sees it');
		await card.evaluate((node) => { node.closest('.chat-container').style.display = ''; });
		await page.waitForFunction((one) => !one.isConnected, before);
		await stage(card, 'on').waitFor();
		assert.ok(await moves(page, card), 'it moves again');
		assert.equal(await slider(card, 'Glow').inputValue(), '0.3', 'with what was turned');
		await take();
		await stage(card, 'failed').waitFor();
		assert.match(await card.getByRole('alert').innerText(), /Your graphics card dropped this one/);
		await picture(page, 'dropped');
		await button(card, 'Retry').click();
		await stage(card, 'on').waitFor();
	});
	await step('under a spoiler its name is covered too, and nothing is fetched', async () => {
		await page.locator('.chat-container input[type=file][hidden]:not([data-media-input])').setInputFiles([await file('sky.frag')]);
		await page.locator('.chat-container .staged-file__name').first().waitFor();
		await page.locator('.chat-container .staged-option').filter({ hasText: /spoiler/i }).first().click();
		fetched.length = 0;
		await page.locator('.chat-container [contenteditable=true], .chat-container textarea').first().press('Enter');
		const row = page.locator('.chat-container [data-message-id]').last(), closed = row.locator('[data-covers]');
		await closed.waitFor();
		await page.waitForTimeout(400);
		assert.doesNotMatch(await row.innerText(), /sky|frag/i);
		assert.equal(await row.locator('.shader').count(), 0);
		assert.deepEqual(fetched.filter((path) => path.startsWith('/uploads/')), []);
		await picture(page, 'covered');
		await closed.focus();
		await page.keyboard.press('Enter');
		await stage(page.locator('.chat-container .shader').last(), 'off').waitFor();
		assert.deepEqual(fetched.filter((path) => path.startsWith('/uploads/')), [], 'opening the cover does not play it');
	});
	for (const [what, rounds] of [['slow', 150_000], ['endless', 3_000_000]]) await step(`one that is too heavy lets go and says so (${what})`, async () => {
		const much = await post(page, [made(`${what}.frag`, heavy(rounds))]);
		await much.scrollIntoViewIfNeeded();
		await page.evaluate(() => { globalThis.__wabiShaderPatience = 1; });
		await much.locator('.start').click();
		await stage(much, 'failed').waitFor({ timeout: 90_000 });
		assert.match(await much.getByRole('alert').innerText(), /too heavy for your computer/);
		const from = Date.now();
		await page.evaluate(() => new Promise((done) => requestAnimationFrame(done)));
		assert.ok(Date.now() - from < 5000, 'the page goes on');
		await page.waitForTimeout(1500);
		await stage(much, 'failed').waitFor();
		if (what === 'slow') await picture(page, 'too-heavy');
		await page.evaluate(() => { globalThis.__wabiShaderPatience = 30; });
	});

	await step('in the gallery it has a kind of its own', async () => {
		await openRoom(page, 'art');
		await page.locator('.gallery-channel input[type=file]').setInputFiles([await file('water.gdshader'), await file('sky.frag'), { name: 'hills.png', mimeType: 'image/png', buffer: hills }]);
		await page.locator('.works .gallery-card').nth(2).waitFor();
		await picture(page, 'gallery');
		await button(page.locator('.gallery-tools'), 'Shader').click();
		await page.locator('.works .gallery-card').nth(2).waitFor({ state: 'detached' });
		assert.equal(await page.locator('.works .gallery-card').count(), 2);
	});
	const viewer = page.locator('.viewer');
	await step('a press opens it big and plays it, and the arrows only show the next one', async () => {
		await page.locator('.works .gallery-card[aria-label="Open water.gdshader"]').click();
		await stage(viewer, 'on').waitFor();
		assert.ok(await moves(page, viewer.locator('.shader')), 'it moves');
		await picture(page, 'gallery-big');
		const over = await viewer.locator('.step').evaluateAll((steps) => steps.flatMap((step) => {
			const a = step.getBoundingClientRect();
			return [...document.querySelectorAll('.viewer .knob')].filter((knob) => { const b = knob.getBoundingClientRect(); return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom; }).map((knob) => knob.title);
		}));
		assert.deepEqual(over, [], 'the arrows lie on no slider');
		await slider(viewer, 'Ripples').press('ArrowRight');
		assert.equal(await viewer.locator('.viewer__name').innerText(), 'water.gdshader', 'the arrow turned the slider');
		await button(viewer, 'Next').click();
		await stage(viewer, 'off').waitFor();
		assert.equal(await viewer.locator('.viewer__name').innerText(), 'sky.frag');
		await viewer.locator('textarea').fill('The hills are lovely');
		await button(viewer, 'Send feedback').click();
		await viewer.getByText('The hills are lovely').first().waitFor();
		await page.keyboard.press('Escape');
		await viewer.waitFor({ state: 'detached' });
	});

	await step('where less motion is wanted it is a still picture first', async () => {
		const calm = await open(await device(jonas, { reducedMotion: 'reduce' }));
		await openRoom(calm, 'talk');
		const card = calm.locator('.chat-container .shader').first();
		await card.scrollIntoViewIfNeeded();
		await card.locator('.start').click();
		await stage(card, 'on').waitFor();
		await rests(calm, card);
		// A still one rests as well: a slider that is turned out of sight draws when it is seen again.
		await card.evaluate((node) => { node.closest('.chat-container').style.visibility = 'hidden'; node.closest('.chat-container').style.display = 'none'; });
		// The browser says so with one of its next pictures, and a busy machine makes few of them.
		await calm.waitForTimeout(3000);
		const drawn = await calm.evaluate(() => new Promise((done) => {
			let times = 0;
			const real = WebGL2RenderingContext.prototype.drawArrays;
			WebGL2RenderingContext.prototype.drawArrays = function (...all) { times += 1; return real.apply(this, all); };
			const knob = document.querySelector('.chat-container .shader input[type=range]');
			knob.value = '0.9'; knob.dispatchEvent(new Event('input', { bubbles: true }));
			setTimeout(() => { WebGL2RenderingContext.prototype.drawArrays = real; done(times); }, 500);
		}));
		assert.equal(drawn, 0, 'nothing is drawn while nobody sees it');
		await card.evaluate((node) => { node.closest('.chat-container').style.visibility = ''; node.closest('.chat-container').style.display = ''; });
		await rests(calm, card);
		await button(card, 'Play').click();
		assert.ok(await moves(calm, card), 'the next press moves it');
		await calm.close();
	});
	for (const [language, name] of [['en', 'Play'], ['es', 'Reproducir'], ['th', 'เล่น']]) await step(`on a phone (${language})`, async () => {
		const context = await rooms.phone(jonas, language), small = await open(context);
		await openRoom(small, 'talk');
		const card = small.locator('.chat-container .shader').nth(1);
		await card.scrollIntoViewIfNeeded();
		await card.locator('.start').tap();
		await stage(card, 'on').waitFor();
		await card.evaluate((node) => node.scrollIntoView({ block: 'center' }));
		await picture(small, `phone-${language}`);
		assert.deepEqual(await tooSmall(small, '.shader'), []);
		await card.locator('.acts button').last().tap();
		await small.locator('.viewer [data-shader-stage="on"]').waitFor();
		await picture(small, `phone-big-${language}`);
		assert.deepEqual(await tooSmall(small, '.viewer'), []);
		assert.ok(await small.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'nothing hangs over the edge');
		await small.goBack();
		await small.locator('.viewer').waitFor({ state: 'detached' });
		await openRoom(small, 'art');
		await small.locator('.works .gallery-card[data-work]').filter({ hasText: 'water' }).first().tap();
		await small.locator('.viewer [data-shader-stage="on"]').waitFor();
		await picture(small, `phone-gallery-${language}`);
		assert.deepEqual(await tooSmall(small, '.viewer .stand'), []);
		await context.close();
	});
	assert.deepEqual(errors, [], 'no errors in the page');
	console.log('all right');
} finally {
	await rooms.stop();
}
