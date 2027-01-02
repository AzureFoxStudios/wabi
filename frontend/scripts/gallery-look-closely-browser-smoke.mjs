// Looking closely at a picture, in the real app against an empty server of its own, with made-up people:
// lists show small copies and the photo comes when somebody opens it, the wheel, the buttons, the keys, dragging,
// two fingers and a double tap zoom, and the dots people left stay on their spot and keep their size.
// Run from frontend, after a static build: node scripts/gallery-look-closely-browser-smoke.mjs
// WABI_SMOKE_SCREENSHOTS=<folder> keeps pictures of the screen there.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { pictureRooms } from './picture-rooms.mjs';

const rooms = await pictureRooms(chromium, 'gallery-look-closely');
const { register, call, step, picture, tooSmall, openRoom, open, device } = rooms;
const near = (a, b, by, what) => assert.ok(Math.abs(a - b) <= by, `${what}: ${a} and ${b}`);

/** A photo the size a phone takes them, with noise in it so that it weighs something. */
async function photo(hue) {
	const page = await rooms.browser.newPage();
	const data = await page.evaluate((hue) => {
		const canvas = Object.assign(document.createElement('canvas'), { width: 3000, height: 2000 });
		const pen = canvas.getContext('2d'), sky = pen.createLinearGradient(0, 0, 0, 2000);
		sky.addColorStop(0, `hsl(${hue} 60% 28%)`); sky.addColorStop(1, `hsl(${hue + 50} 70% 70%)`);
		pen.fillStyle = sky; pen.fillRect(0, 0, 3000, 2000);
		for (let n = 0; n < 9000; n++) {
			pen.fillStyle = `hsl(${hue + (n % 90)} 55% ${25 + (n * 7) % 50}% / 0.5)`;
			pen.beginPath(); pen.arc((n * 397) % 3000, (n * 211) % 2000, 4 + (n % 23), 0, 7); pen.fill();
		}
		return canvas.toDataURL('image/jpeg', 0.93).split(',')[1];
	}, hue);
	await page.close();
	return Buffer.from(data, 'base64');
}
const viewer = (page) => page.locator('.viewer');
const card = (page, name) => page.locator(`.works .gallery-card[aria-label="Open ${name}"]`);
const add = (page, files) => page.locator('.gallery-channel input[type=file]').setInputFiles(files.map(([name, buffer]) => ({ name, mimeType: 'image/jpeg', buffer })));
const button = (page, name) => viewer(page).getByRole('button', { name, exact: true });
/** The number in the bar, and what is really on screen: both have to say the same. */
async function zoomed(page) {
	return page.evaluate(() => {
		const shown = document.querySelector('.viewer .picture'), frame = document.querySelector('.viewer .stand');
		const { left, top, width, height } = shown.getBoundingClientRect(), around = frame.getBoundingClientRect();
		return { left, top, width, height, scale: width / shown.offsetWidth, said: Number.parseInt(document.querySelector('.viewer .zoom__now').textContent, 10), frame: { left: around.left, top: around.top, right: around.right, bottom: around.bottom } };
	});
}
/** Once whatever glides has arrived. */
async function settled(page) {
	let last = '';
	for (let tries = 0; tries < 60; tries++) {
		const now = await zoomed(page), text = JSON.stringify(now);
		if (text === last) return now;
		last = text;
		await page.waitForTimeout(60);
	}
	throw new Error('the picture never came to rest');
}
/** Which place of the picture is there, in percent. */
const placeAt = (at, x, y) => ({ x: ((x - at.left) / at.width) * 100, y: ((y - at.top) / at.height) * 100 });
const dot = async (page, which = 'button.marker') => viewer(page).locator(which).first().evaluate((node) => {
	const { left, top, width, height } = node.getBoundingClientRect();
	return { x: left + width / 2, y: top + height / 2, width, height };
});
/** Fingers of a real touch screen: each entry is where every finger is at that moment. */
async function fingers(page, moments) {
	const line = await page.context().newCDPSession(page);
	const send = (type, at) => line.send('Input.dispatchTouchEvent', { type, touchPoints: at.map(([x, y], id) => ({ x, y, id })) });
	let down = 0;
	for (const at of moments) {
		await send(at.length > down ? 'touchStart' : at.length < down ? 'touchEnd' : 'touchMove', at);
		down = at.length;
		await page.waitForTimeout(16);
	}
	await line.detach();
}

/** Two taps as quick as a finger's, however slow this machine draws. */
async function twice(page, x, y) {
	const line = await page.context().newCDPSession(page);
	const send = (type, touchPoints) => line.send('Input.dispatchTouchEvent', { type, touchPoints });
	const tap = () => Promise.all([send('touchStart', [{ x, y }]), send('touchEnd', [])]);
	const first = tap();
	await new Promise((resolve) => setTimeout(resolve, 90));
	await Promise.all([first, tap()]);
	await line.detach();
}

try {
	const [mira, jonas] = [await register('mira'), await register('jonas')];
	await rooms.room('art', 'gallery', mira, jonas);
	const [first, second] = [await photo(200), await photo(20)];
	assert.ok(first.length > 700_000, `a photo with some weight (${first.length})`);
	const mine = await device(mira), page = await open(mine);
	await openRoom(page, 'art');

	await step('what is uploaded shows up by itself, with the rest of the page left alone', async () => {
		await add(page, [['harbour.jpg', first]]);
		await card(page, 'harbour.jpg').waitFor();
		await page.evaluate(() => {
			window.blinked = 0;
			new MutationObserver(() => { if (document.querySelector('.gallery-loading')) window.blinked++; }).observe(document.body, { childList: true, subtree: true });
		});
		await add(page, [['market.jpg', second]]);
		await card(page, 'market.jpg').waitFor();
		await page.locator('.gallery-uploaded').waitFor();
		assert.equal(await page.evaluate(() => window.blinked), 0, 'the works there were stay on the page');
	});

	const theirs = await device(jonas), other = await open(theirs);
	const files = [];
	theirs.on('response', async (answer) => {
		if (/\/uploads\//.test(answer.url())) files.push({ small: answer.url().includes('size=small'), size: Number(answer.headers()['content-length'] ?? 0) });
	});
	await step('the page shows small copies, and the photo comes when somebody opens it', async () => {
		await openRoom(other, 'art');
		await card(other, 'market.jpg').locator('img').evaluate((image) => image.decode());
		await card(other, 'harbour.jpg').locator('img').evaluate((image) => image.decode());
		await other.waitForTimeout(500);
		assert.ok(files.length >= 2 && files.every((file) => file.small && file.size < 260_000), JSON.stringify(files));
		// The photo takes its time: the small one is there meanwhile, and as large.
		let letGo;
		const held = new Promise((done) => { letGo = done; });
		await other.route((url) => url.pathname.startsWith('/uploads/') && !url.search.includes('size=small'), async (route) => { await held; await route.continue(); });
		await card(other, 'harbour.jpg').click();
		const shown = viewer(other).locator('.picture img');
		await other.waitForFunction(() => document.querySelector('.viewer .picture img')?.naturalWidth === 960);
		await viewer(other).getByRole('progressbar', { name: 'Loading the full picture' }).waitFor();
		const before = await shown.boundingBox();
		await picture(other, 'small-first');
		letGo();
		await other.waitForFunction(() => document.querySelector('.viewer .picture img').naturalWidth === 3000);
		const after = await shown.boundingBox();
		for (const side of ['x', 'y', 'width', 'height']) near(before[side], after[side], 1, `the photo takes exactly the place of its small copy (${side})`);
		await viewer(other).getByRole('progressbar').waitFor({ state: 'detached' });
		await other.unroute(() => true).catch(() => {});
		await other.keyboard.press('Escape');
		await viewer(other).waitFor({ state: 'detached' });
	});

	await step('a photo that does not come says so, and Retry brings it', async () => {
		const large = (url) => url.pathname.startsWith('/uploads/') && !url.search.includes('size=small');
		await other.unrouteAll();
		await other.route(large, (route) => route.abort());
		await card(other, 'market.jpg').click();
		await viewer(other).getByText('The full picture didn\'t load.', { exact: true }).waitFor();
		await picture(other, 'not-loaded');
		assert.equal(await viewer(other).locator('.picture img').evaluate((image) => image.naturalWidth), 960, 'the small one stays');
		await other.unroute(large);
		await viewer(other).getByRole('button', { name: 'Retry', exact: true }).click();
		await other.waitForFunction(() => document.querySelector('.viewer .picture img').naturalWidth === 3000);
		await other.keyboard.press('Escape');
		await viewer(other).waitFor({ state: 'detached' });
		// The same one again, right away.
		await card(other, 'market.jpg').click();
		await other.waitForFunction(() => document.querySelector('.viewer .picture img')?.naturalWidth === 3000);
		await viewer(other).getByRole('progressbar').waitFor({ state: 'detached' });
		await other.keyboard.press('Escape');
		await viewer(other).waitFor({ state: 'detached' });
	});

	await step('the wheel goes closer to what is under the pointer, and the dot stays on its spot', async () => {
		await card(page, 'harbour.jpg').click();
		await page.waitForFunction(() => document.querySelector('.viewer .picture img')?.naturalWidth === 3000);
		const whole = await settled(page);
		assert.equal(whole.said, 100);
		const spot = { x: whole.left + whole.width * 0.3, y: whole.top + whole.height * 0.4 };
		await page.mouse.click(spot.x, spot.y);
		await viewer(page).locator('.lightbox-feedback-input').fill('This light is lovely');
		await page.keyboard.press('Enter');
		await viewer(page).locator('button.marker').waitFor();

		const at = { x: whole.left + whole.width * 0.35, y: whole.top + whole.height * 0.5 }, under = placeAt(whole, at.x, at.y);
		await page.mouse.move(at.x, at.y);
		for (let turn = 0; turn < 5; turn++) await page.mouse.wheel(0, -100);
		const close = await settled(page);
		assert.ok(close.scale > 2, `closer: ${close.scale}`);
		near(close.said, close.scale * 100, 1.5, 'the number in the bar');
		const now = placeAt(close, at.x, at.y);
		near(now.x, under.x, 0.3, 'the same place is under the pointer, across'); near(now.y, under.y, 0.3, 'and down');
		const mark = await dot(page), on = placeAt(close, mark.x, mark.y);
		near(on.x, 30, 0.4, 'the dot stays on its spot, across'); near(on.y, 40, 0.4, 'and down');
		near(mark.width, 24, 0.5, 'and as large as before');
		await picture(page, 'close');
	});

	await step('a trackpad’s many tiny steps add up', async () => {
		await viewer(page).locator('.viewer__name').click();
		await page.keyboard.press('0');
		const whole = await settled(page);
		await page.mouse.move(whole.left + whole.width / 2, whole.top + whole.height / 2);
		await page.keyboard.down('Control');
		for (let turn = 0; turn < 60; turn++) await page.mouse.wheel(0, -0.4);
		await page.keyboard.up('Control');
		assert.ok((await settled(page)).scale > 1.1, 'closer, a little at a time');
		for (let turn = 0; turn < 5; turn++) await page.mouse.wheel(0, -100);
		assert.ok((await settled(page)).scale > 2);
	});

	await step('dragging moves it and leaves no dot, a press sets one on the right spot', async () => {
		const from = await settled(page);
		const middle = { x: (from.frame.left + from.frame.right) / 2, y: (from.frame.top + from.frame.bottom) / 2 };
		await page.mouse.move(middle.x, middle.y);
		await page.mouse.down();
		await page.mouse.move(middle.x + 60, middle.y + 40, { steps: 4 });
		await page.mouse.up();
		const moved = await settled(page);
		near(moved.left - from.left, 60, 1.5, 'moved across'); near(moved.top - from.top, 40, 1.5, 'moved down');
		assert.equal(await viewer(page).locator('.marker--new').count(), 0);
		// Never further than its edge.
		await page.mouse.down();
		await page.mouse.move(middle.x + 5000, middle.y + 5000, { steps: 4 });
		await page.mouse.up();
		const edge = await settled(page);
		assert.ok(edge.left <= edge.frame.left + 1 && edge.top <= edge.frame.top + 1, JSON.stringify(edge));

		await page.mouse.click(middle.x, middle.y);
		const mark = await dot(page, '.marker--new');
		near(mark.x, middle.x, 1.5, 'the new dot is where the pointer was, across'); near(mark.y, middle.y, 1.5, 'and down');
		await viewer(page).locator('.lightbox-feedback-input').fill('');
	});

	await step('buttons and keys do the same, and 0 is the whole picture again', async () => {
		await viewer(page).locator('.viewer__name').click();
		await page.keyboard.press('0');
		assert.equal((await settled(page)).said, 100);
		await button(page, 'Zoom in').click();
		assert.equal((await settled(page)).said, 150);
		await button(page, 'Zoom out').click();
		assert.equal((await settled(page)).said, 100);
		await button(page, 'Zoom out').click();
		assert.equal((await settled(page)).said, 100, 'never smaller than the whole picture');
		await page.keyboard.press('+'); await page.keyboard.press('+');
		const from = await settled(page);
		assert.equal(from.said, 225);
		await page.keyboard.press('Shift+ArrowRight');
		const right = await settled(page);
		assert.ok(right.left < from.left - 50, 'what is further right comes into sight');
		// Enter sets the dot in the middle of what is seen.
		await viewer(page).locator('.picture__press').focus();
		await page.keyboard.press('Enter');
		const mark = await dot(page, '.marker--new');
		near(mark.x, (right.frame.left + right.frame.right) / 2, 1.5, 'the dot by keyboard, across');
		// While somebody writes, these keys are letters.
		await viewer(page).locator('.lightbox-feedback-input').fill('');
		await page.keyboard.type('0 + 0');
		assert.equal(await viewer(page).locator('.lightbox-feedback-input').inputValue(), '0 + 0');
		assert.equal((await settled(page)).said, 225);
		await viewer(page).locator('.lightbox-feedback-input').fill('');
		// A comment in the list brings its dot into sight.
		for (let turn = 0; turn < 4; turn++) await page.evaluate(() => document.activeElement?.blur()).then(() => page.keyboard.press('Shift+ArrowRight'));
		const away = JSON.stringify(await settled(page));
		await viewer(page).locator('.said').first().click();
		for (let tries = 0; tries < 50 && JSON.stringify(await zoomed(page)) === away; tries++) await page.waitForTimeout(20);
		const there = await settled(page), its = await dot(page);
		assert.ok(its.x > there.frame.left && its.x < there.frame.right && its.y > there.frame.top && its.y < there.frame.bottom, 'the dot is in sight');
		await page.keyboard.press('ArrowRight');
		await page.waitForFunction(() => document.querySelector('.viewer .zoom__now').textContent === '100%');
		assert.notEqual(await viewer(page).locator('.viewer__name').textContent(), 'harbour.jpg');
		await page.keyboard.press('Escape');
		await viewer(page).waitFor({ state: 'detached' });
	});

	await step('with a finger: two of them zoom, a double tap goes closer and back, one tap sets a dot', async () => {
		for (const language of ['th', 'es', 'en']) {
			const context = await rooms.phone(jonas, language), phone = await open(context);
			await openRoom(phone, 'art');
			await phone.locator('.works .gallery-card').last().tap();
			await phone.waitForFunction(() => document.querySelector('.viewer .picture img')?.naturalWidth === 3000);
			const whole = await settled(phone);
			assert.deepEqual(await tooSmall(phone, '.viewer', '.marker, .marker *'), [], language);
			const x = whole.left + whole.width / 2, y = whole.top + whole.height / 2;
			await fingers(phone, [[[x - 30, y]], [[x - 30, y], [x + 30, y]], ...[45, 60, 75, 90].map((by) => [[x - by, y], [x + by, y]]), []]);
			const close = await settled(phone);
			near(close.scale, 3, 0.15, `${language}: three times as far apart is three times as close`);
			assert.equal(await viewer(phone).locator('.marker--new').count(), 0, 'two fingers leave no dot');
			await picture(phone, `phone-close-${language}`);
			await fingers(phone, [[[x, y]], [[x - 12, y]], [[x - 25, y]], [[x - 40, y]], []]);
			near((await settled(phone)).left - close.left, -40, 2, 'one finger moves it');
			await twice(phone, x, y);
			assert.equal((await settled(phone)).said, 100, 'a double tap goes back to the whole picture');
			await phone.waitForTimeout(400);
			await twice(phone, x, y);
			assert.equal((await settled(phone)).said, 250, 'and closer');
			await phone.waitForTimeout(400);
			assert.equal(await viewer(phone).locator('.marker--new').count(), 0, 'a double tap leaves no dot');
			await phone.touchscreen.tap(x, y);
			await viewer(phone).locator('.marker--new').waitFor();
			const mark = await dot(phone, '.marker--new');
			near(mark.x, x, 1.5, 'the dot is where the finger was');
			await picture(phone, `phone-dot-${language}`);
			await context.close();
		}
	});

	await step('an album’s viewer looks closely the same way', async () => {
		const beside = await open(await device(mira, { viewport: { width: 1600, height: 900 } }));
		await openRoom(beside, 'art');
		await beside.getByRole('button', { name: 'Add panels' }).click();
		await beside.getByRole('button', { name: 'Add Media to the rail' }).click();
		await beside.locator('.stub[data-panel-id="media"]').click();
		await beside.locator('.media-albums-tab .album-card-preview').first().click();
		await button(beside, 'Zoom in').click(); await button(beside, 'Zoom in').click();
		const said = (text) => beside.waitForFunction((text) => document.querySelector('.viewer .zoom__now').textContent === text, text);
		await said('225%');
		await picture(beside, 'album');
		await beside.keyboard.press('0');
		await said('100%');
		// The photo that does not come says so here as well.
		const large = (url) => url.pathname.startsWith('/uploads/') && !url.search.includes('size=small');
		await beside.route(large, (route) => route.abort());
		await button(beside, 'Next album item').click();
		await viewer(beside).getByText('The full picture didn\'t load.', { exact: true }).waitFor();
		await picture(beside, 'album-not-loaded');
		await beside.unroute(large);
		await viewer(beside).getByRole('button', { name: 'Retry', exact: true }).click();
		await beside.waitForFunction(() => document.querySelector('.viewer .stand img')?.naturalWidth === 3000);
		await beside.keyboard.press('Escape');
		await viewer(beside).waitFor({ state: 'detached' });
	});

	await step('whoever moves on from a picture that is still coming gets the next one whole', async () => {
		const small = await page.evaluate(() => {
			const canvas = Object.assign(document.createElement('canvas'), { width: 400, height: 300 });
			const pen = canvas.getContext('2d');
			pen.fillStyle = '#2f6f73'; pen.fillRect(0, 0, 400, 300);
			return canvas.toDataURL('image/jpeg').split(',')[1];
		});
		await add(page, [['sign.jpg', Buffer.from(small, 'base64')]]);
		await card(page, 'sign.jpg').waitFor();
		const where = await card(page, 'sign.jpg').locator('img').evaluate((image) => new URL(image.currentSrc || image.src).pathname);
		const slow = await open(await device(jonas));
		let letGo;
		const held = new Promise((done) => { letGo = done; });
		await slow.route((url) => url.pathname === where, async (route) => { await held; await route.abort().catch(() => {}); });
		await openRoom(slow, 'art');
		await card(slow, 'sign.jpg').click();
		await viewer(slow).getByText('sign.jpg').first().waitFor();
		await button(slow, 'Next').click();
		await slow.waitForFunction(() => document.querySelector('.viewer .picture img')?.naturalWidth === 3000);
		assert.equal(await viewer(slow).getByText('The full picture didn\'t load.', { exact: true }).count(), 0);
		letGo();
	});

	assert.deepEqual(rooms.errors, []);
	console.log('looking closely: all steps passed');
} finally {
	await rooms.stop();
}
