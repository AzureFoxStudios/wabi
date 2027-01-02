// A channel beside the page costs next to nothing: what is counted here is work, not time, so it holds on any machine.
// A message draws and styles its own row and no other, rows that roll by under the mouse are left alone, a letter makes the
// browser lay out the page once, and pulling the edge of the side doesn't style the whole page again.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startApp } from './signed-in-page.mjs';
import { personOnline } from './history-pages.mjs';

const ROWS = 90;
const app = await startApp(chromium);
try {
	const mira = await app.api.register('mira'), nora = await app.api.register('nora');
	const make = async (name) => {
		const { status, body } = await app.api('/channels', { token: mira.token, body: { name, channel_type: 'text' } });
		assert.ok(status < 300, `room ${name}: ${status}`);
		await app.api(`/channels/${body.id}/join`, { token: nora.token, body: {} });
		return body.id;
	};
	const rooms = { middle: await make('harbour'), side: await make('workshop') }, third = await make('garden');
	// Half of it is written by the person who looks: their own rows take another way to the page.
	const other = await personOnline(app.server.origin, nora, 'nora'), self = await personOnline(app.server.origin, mira, 'mira');
	const line = (room, i, words) => (i % 4 < 2 ? self : other).say(room, words);
	for (const room of Object.values(rooms)) for (let i = 0; i < ROWS; i++) await line(room, i, i % 7 ? `line ${i}` : `line ${i}, a longer one that goes on for a while and then some more, so that not every row is one line high`);

	for (let i = 0; i < 50; i++) await line(third, i, `growing ${i}`);

	const device = await app.device({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
	// What is read out of text into elements: once for each icon, not once for each key of each message.
	await device.addInitScript(() => {
		const html = Object.getOwnPropertyDescriptor(Element.prototype, 'innerHTML');
		window.__read = 0;
		Object.defineProperty(Element.prototype, 'innerHTML', { ...html, set(text) { window.__read++; html.set.call(this, text); } });
	});
	// Every row says when it was written; drawing it again asks for that again.
	await device.addInitScript(() => {
		const iso = Date.prototype.toISOString;
		window.__asked = [];
		Date.prototype.toISOString = function () { window.__asked.push(this.getTime()); return iso.call(this); };
	});
	// Drawing a message's words asks for them in the cache of `parseMessage` (markdown.ts).
	await device.addInitScript(() => {
		const get = Map.prototype.get;
		window.__words = [];
		Map.prototype.get = function (key) { if (typeof key === 'string' && /^\d+:\d+:chat:/.test(key)) window.__words.push(key); return get.call(this, key); };
	});
	const page = await app.tab(device, mira);
	const row = (id) => page.locator(`[data-channel-id="${id}"]`).first();
	await row(rooms.middle).click();
	// What was seen of the side, picture by picture, from the first one on.
	await page.evaluate(() => {
		window.__seen = [];
		const drawn = new MessageChannel();
		drawn.port1.onmessage = () => { const pane = document.querySelector('.right-panel .messages-pane'); if (pane?.offsetWidth && pane.querySelector('.message')) window.__seen.push(pane.dataset.below ?? ''); if (window.__seen.length < 30) requestAnimationFrame(() => drawn.port2.postMessage(0)); };
		drawn.port2.postMessage(0);
	});
	await row(rooms.side).click({ button: 'right' });
	await page.getByRole('menuitem', { name: /beside the page/i }).click();
	const field = { middle: page.locator('.main-content .composer__input'), side: page.locator('.right-panel .composer__input') };
	const list = { middle: page.locator('.main-content .messages'), side: page.locator('.right-panel .messages') };
	for (const which of ['middle', 'side']) await list[which].locator('.message', { hasText: `line ${ROWS - 1}` }).waitFor();
	const quiet = () => page.waitForTimeout(600);
	await quiet();
	const first = await page.evaluate(() => window.__seen);
	assert.ok(first.length > 5 && first.every((below) => below === '560'), `a thin side is thin from its first picture on: ${first}`);
	const cdp = await device.newCDPSession(page);
	/** How many elements the browser gave their style while this ran. */
	const styledBy = async (run) => {
		let styled = 0;
		const heard = ({ value }) => { for (const { name, args } of value) if (name === 'UpdateLayoutTree') styled += args?.elementCount ?? 0; };
		cdp.on('Tracing.dataCollected', heard);
		await cdp.send('Tracing.start', { transferMode: 'ReportEvents', traceConfig: { includedCategories: ['devtools.timeline', 'disabled-by-default-devtools.timeline'] } });
		await run();
		const ended = new Promise((resolve) => cdp.once('Tracing.tracingComplete', resolve));
		await cdp.send('Tracing.end');
		await ended;
		cdp.off('Tracing.dataCollected', heard);
		return styled;
	};

	// --- a message -----------------------------------------------------------------------------------------------------
	for (const which of ['middle', 'side']) {
		await page.evaluate(() => { window.__asked = []; window.__words = []; });
		const words = `a new one in the ${which}`;
		const styled = await styledBy(async () => {
			await other.say(rooms[which], words);
			await list[which].locator('.message', { hasText: words }).waitFor();
			await quiet();
		});
		const again = await page.evaluate(() => { const rows = new Set([...document.querySelectorAll('.message time')].map((one) => one.dateTime)); return [...new Set(window.__asked)].filter((at) => rows.has(new Date(at).toISOString())).length; });
		assert.ok(again <= 4, `a message in the ${which} draws its own row and the one before it, not ${again} rows`);
		const read = new Set((await page.evaluate(() => window.__words)).map((key) => key.match(/:(line \d+|a new one in)/)?.[1]));
		assert.ok(read.has('a new one in') && read.size <= 3, `a message in the ${which} reads its own words and not those of ${read.size} rows`);
		const inList = await list[which].evaluate((one) => one.querySelectorAll('*').length);
		assert.ok(styled < inList / 2, `a message in the ${which} styles ${styled} elements, its whole list has ${inList}`);
	}

	// --- a whole room ---------------------------------------------------------------------------------------------------
	await page.evaluate(() => { window.__read = 0; });
	await row(third).click();
	await list.middle.locator('.message', { hasText: 'growing 49' }).waitFor();
	await quiet();
	const [read, shown] = await page.evaluate(() => [window.__read, document.querySelectorAll('.main-content .message').length]);
	assert.ok(shown > 40 && read < shown * 4, `a room of ${shown} messages reads ${read} pieces of text into elements`);
	assert.ok(await page.locator('.main-content .message-actions svg').first().evaluate((one) => one.childElementCount), 'the keys have their drawings');
	await row(rooms.middle).click();
	await list.middle.locator('.message', { hasText: 'a new one in the middle' }).waitFor();
	await quiet();

	// --- rolling -------------------------------------------------------------------------------------------------------
	await page.evaluate(() => {
		window.__placed = 0;
		new MutationObserver((changes) => { window.__placed += changes.filter(({ target }) => target.classList.contains('message-actions') && target.style.getPropertyValue('--tool-x')).length; }).observe(document.body, { subtree: true, attributes: true, attributeFilter: ['style'] });
	});
	for (const which of ['middle', 'side']) {
		await list[which].hover();
		await quiet();
		await page.evaluate(() => { window.__placed = 0; });
		for (let i = 0; i < 40; i++) { await page.mouse.wheel(0, -60); await page.waitForTimeout(16); }
		const rolling = await page.evaluate(() => window.__placed);
		assert.ok(rolling <= 2, `no keys for the rows that roll by in the ${which}, but ${rolling} got theirs`);
		// It stands still: the row under the mouse has its keys.
		const keys = page.locator('.message:hover .message-actions');
		await page.waitForFunction(() => { const keys = document.querySelector('.message:hover .message-actions'); return keys && keys.dataset.place !== 'later' && getComputedStyle(keys).visibility === 'visible' && getComputedStyle(keys).opacity === '1'; });
		assert.equal(await keys.count(), 1);
	}

	// --- a letter ------------------------------------------------------------------------------------------------------
	await cdp.send('Performance.enable');
	const done = async (name) => (await cdp.send('Performance.getMetrics')).metrics.find((one) => one.name === name).value;
	for (const which of ['middle', 'side']) {
		await field[which].click();
		await page.keyboard.type('so ');
		await quiet();
		const before = await done('LayoutCount'), words = 'the quick brown fox';
		for (const letter of words) { await page.keyboard.type(letter); await page.waitForTimeout(60); }
		const each = ((await done('LayoutCount')) - before) / words.length;
		assert.ok(each < 2.3, `a letter in the ${which} lays out the page ${each.toFixed(1)} times`);
		// The field still grows with its words and gets low again without them.
		const height = () => field[which].evaluate((one) => one.offsetHeight);
		const low = await height();
		await page.keyboard.type(' and a lot more words, until they need a second line in a field that is as wide as this one is here, and maybe even a third line');
		await page.keyboard.press('Shift+Enter');
		await page.keyboard.type('the last line');
		assert.ok(await height() > low, `the field in the ${which} grows`);
		assert.ok(await field[which].evaluate((one) => one.scrollHeight <= one.clientHeight + 1), 'and shows all its words');
		await page.keyboard.press('ControlOrMeta+a');
		await page.keyboard.type('x');
		assert.equal(await height(), low, `the field in the ${which} is one line high again`);
		await page.keyboard.press('Backspace');
	}

	// --- the edge ------------------------------------------------------------------------------------------------------
	const width = () => page.locator('.right-panel-zone').evaluate((one) => one.offsetWidth), narrow = await width();
	const edge = await page.locator('.resize-handle-right').boundingBox(), x = edge.x + edge.width / 2, y = edge.y + 300;
	await page.mouse.move(x, y);
	await page.mouse.down();
	await quiet();
	const STEPS = 20;
	const styled = await styledBy(async () => { for (let i = 1; i <= STEPS; i++) { await page.mouse.move(x - i * 5, y); await page.waitForTimeout(30); } });
	await page.mouse.up();
	const all = await page.evaluate(() => document.querySelectorAll('*').length), each = styled / STEPS;
	assert.ok(each < all / 4, `a step of the edge styles ${Math.round(each)} of ${all} elements`);
	const pulled = await width() - narrow;
	assert.ok(Math.abs(pulled - STEPS * 5) <= edge.width, `the side is as wide as it was pulled: by ${pulled} and not ${STEPS * 5}`);
	// On a slow machine the edge follows the mouse all the same: what is in the columns keeps its width on the way and gets
	// the new one when the mouse rests.
	const rested = () => page.waitForFunction(() => { const stack = document.querySelector('.chat-stack'), side = document.querySelector('.right-panel-body > *'); return !stack.style.width && !side.style.width && stack.offsetWidth === stack.parentElement.clientWidth; });
	const from = await page.locator('.resize-handle-right').boundingBox(), start = from.x + from.width / 2, wide = await width();
	// Somebody reads further up. The line at the top stays there, although all the lines above wrap in another way.
	await list.middle.evaluate((one) => { one.scrollTop = one.scrollHeight / 2; });
	await quiet();
	const reading = () => list.middle.evaluate((one) => { const top = one.getBoundingClientRect().top, row = window.__reads ??= [...one.querySelectorAll('.message')].find((row) => row.getBoundingClientRect().top >= top); return Math.round(row.getBoundingClientRect().top - top); });
	const place = await reading();
	// Looked at inside the page: asking from here takes longer on a slowed processor than the mouse may rest.
	await page.evaluate(() => {
		const stack = document.querySelector('.chat-stack'), side = document.querySelector('.right-panel-body > *');
		new MutationObserver((changes, watch) => requestAnimationFrame(() => {
			if (window.__held || !stack.style.width || stack.offsetWidth <= stack.parentElement.clientWidth) return;
			const edge = side.parentElement.getBoundingClientRect();
			window.__held = { stack: stack.offsetWidth, room: stack.parentElement.clientWidth, side: side.offsetWidth, body: side.parentElement.clientWidth, over: Boolean(document.elementFromPoint(edge.left + 6, edge.top + 200)?.closest('.main-content')) };
			watch.disconnect();
		})).observe(document.body, { subtree: true, attributes: true, attributeFilter: ['style'] });
	});
	await page.mouse.move(start, y);
	await page.mouse.down();
	await cdp.send('Emulation.setCPUThrottlingRate', { rate: 20 });
	for (let i = 1; i <= 15; i++) { await page.mouse.move(start - i * 2, y); await page.waitForTimeout(40); }
	const held = await page.evaluate(() => window.__held);
	assert.ok(held, 'a slow machine keeps the width of what is in the columns while the edge moves');
	assert.ok(held.stack > held.room && held.side < held.body, `the words aren't wrapped again on the way: ${JSON.stringify(held)}`);
	assert.equal(held.over, false, 'the middle ends at the edge');
	assert.ok(await width() > wide, 'the edge goes with the mouse');
	await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
	await rested();
	await page.mouse.move(start - 300, y, { steps: 10 });
	await rested();
	await quiet();
	// A line of the row above it may come or go: the browser holds on to that one, it is half in sight.
	assert.ok(Math.abs(await reading() - place) <= 50, `the line that was read stood at ${place} and stands at ${await reading()}`);
	await page.mouse.move(start, y);
	await page.mouse.up();
	await rested();
	assert.ok(Math.abs(await width() - wide) <= edge.width, `back where it was: ${wide}, ${await width()}`);
	// Narrow rows have the time beside the name, wide ones in front of it. That follows the edge, in both.
	const stacked = (which) => list[which].locator('.messages-pane .msg-time').last().evaluate((one) => getComputedStyle(one).display === 'none');
	assert.deepEqual([await stacked('middle'), await stacked('side')], [false, true]);
	await page.setViewportSize({ width: 1900, height: 900 });
	await quiet();
	const far = await page.locator('.resize-handle-right').boundingBox();
	await page.mouse.move(far.x + far.width / 2, y);
	await page.mouse.down();
	await page.mouse.move(far.x - 300, y, { steps: 6 });
	await page.mouse.up();
	await page.waitForFunction(() => document.querySelector('.right-panel .messages').clientWidth >= 560);
	await quiet();
	assert.deepEqual([await stacked('middle'), await stacked('side')], [false, false], 'a side as wide as a page looks like one');

	console.log(`PASS channel beside the page: ${Math.round(each)} of ${all} elements styled for a step of the edge`);
	other.socket.close();
	self.socket.close();
} catch (error) {
	await app.failed();
	throw error;
} finally {
	await app.stop();
}
