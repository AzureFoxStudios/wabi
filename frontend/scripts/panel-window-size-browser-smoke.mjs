// A panel in a window of its own is a narrow thing: it opens 460 wide, goes down to 220 by 200 and is whole there,
// has the keys a desktop panel has at any width, and opens again in the size it had last.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startApp } from './signed-in-page.mjs';
import { waitForState } from './office-state-wait.mjs';

const app = await startApp(chromium);
try {
	const mira = await app.api.register('mira');
	const device = await app.device({ deviceScaleFactor: 1 });
	// Playwright makes the screen as small as the window, and a window that fills the screen is not remembered.
	await device.addInitScript(() => Object.defineProperty(screen, 'availWidth', { get: () => 1920 }));
	const page = await app.tab(device, mira);
	await waitForState(page, async () => (await import('/src/lib/layoutStoreStates.ts')).layoutLoaded);
	const general = await page.evaluate(async () => {
		const { channels } = await import('/src/lib/channelStore.ts');
		let rooms;
		channels.subscribe((now) => (rooms = now))();
		return rooms.find(({ name }) => name === 'general').id;
	});

	/** As the sidebar and the dock's button do. */
	const open = async (panel) => {
		const [popup] = await Promise.all([page.waitForEvent('popup'), page.evaluate(async ({ panel, general }) => {
			const panels = await import('/src/lib/detachedPanels.ts');
			if (panel === 'chat') panels.openChannelWindow({ id: general, name: 'general' });
			else panels.openPanelWindow(panel);
		}, { panel, general })]);
		popup.setDefaultTimeout(30_000);
		await popup.locator('.detached__body').waitFor();
		return popup;
	};
	const size = (popup) => popup.evaluate(() => [innerWidth, innerHeight]);
	/** What can be seen and reaches over the right edge. What scrolls there, or stands off screen on purpose, doesn't count. */
	const sticksOut = (popup) => popup.evaluate(() => [...document.querySelectorAll('.detached *')].filter((one) => {
		const box = one.getBoundingClientRect();
		if (box.width <= 1 || box.height <= 1 || box.right <= innerWidth + 1 || getComputedStyle(one).visibility === 'hidden') return false;
		for (let around = one.parentElement; around; around = around.parentElement) if (/auto|scroll/.test(getComputedStyle(around).overflowX)) return false;
		return true;
	}).map((one) => `${one.tagName}.${one.className?.baseVal ?? one.className} to ${Math.round(one.getBoundingClientRect().right)}`));

	let chat = await open('chat');
	assert.deepEqual(await size(chat), [460, 720], 'a channel opens as narrow as a panel');
	const field = chat.locator('.composer__input');
	for (const words of ['first', 'a second one, long enough to need more than one line in a window that is only 220 wide', 'third', 'last']) {
		await field.fill(words);
		await field.press('Enter');
		await chat.locator('.messages-pane .message', { hasText: words }).waitFor();
	}
	const last = chat.locator('.messages-pane .message').last();
	await last.hover();
	assert.equal(await last.locator('.message-actions').evaluate((keys) => getComputedStyle(keys).visibility), 'visible', 'a message has its buttons under the mouse');
	const keys = () => chat.locator('.composer__tools button, .composer__send').evaluateAll((all) => all.map((key) => key.getAttribute('aria-label')));
	const all = await keys();
	await app.picture(chat, 'window-460');

	await app.resize(chat, { width: 220, height: 200 });
	await chat.waitForFunction(() => { const list = document.querySelector('.messages'); return list.scrollHeight > list.clientHeight && list.scrollHeight - list.scrollTop - list.clientHeight < 3; });
	await app.picture(chat, 'window-220-200');
	const box = (selector) => chat.locator(selector).first().evaluate((one) => { const { left, top, right, bottom, width, height } = one.getBoundingClientRect(); return { left, top, right, bottom, width, height }; });
	assert.deepEqual(await keys(), all, 'the field keeps its keys');
	const [head, messages, line, word] = [await box('.detached__head'), await box('.messages'), await box('.composer__field'), await box('.privacy-badge__word')];
	assert.ok(messages.height >= 90, `room for the messages: ${messages.height}`);
	assert.ok(line.height <= 40, `the empty field is one line: ${line.height}`);
	assert.ok(head.top >= 0 && word.bottom <= 200 && word.right <= 220 && word.height > 8, `who can read it is written out: ${JSON.stringify(word)}`);
	assert.deepEqual(await sticksOut(chat), [], 'nothing of a channel sticks out');
	// The sentence behind the word is one press away, whole.
	await chat.locator('.privacy-badge__key').click();
	const popover = await box('.privacy-pop');
	assert.ok(popover.left >= 0 && popover.right <= 220 && popover.top >= 0 && popover.bottom <= 200, `the popover is inside: ${JSON.stringify(popover)}`);
	await chat.keyboard.press('Escape');

	// The size comes back, also a later one.
	for (const [width, height] of [[300, 500], [700, 260]]) {
		await app.resize(chat, { width, height });
		await chat.close({ runBeforeUnload: true });
		await waitForState(page, async (id) => !(await import('/src/lib/windowing/panelWindows.ts')).isWindowed(`channel:${id}`), general);
		chat = await open('chat');
		assert.deepEqual(await size(chat), [width, height], 'a window opens as large as it was');
	}
	await chat.close();

	for (const panel of ['users', 'dms', 'notes', 'scratchpad', 'planner-tasks']) {
		const popup = await open(panel);
		assert.deepEqual(await size(popup), [460, 720], `${panel} has a size of its own`);
		await app.resize(popup, { width: 220, height: 480 });
		await app.picture(popup, `window-220-${panel}`);
		assert.deepEqual(await sticksOut(popup), [], `nothing of ${panel} sticks out`);
		await popup.close();
	}
	console.log('PASS: panels in windows of their own start narrow, are whole at 220 by 200 and come back in their last size');
} catch (error) {
	await app.failed();
	throw error;
} finally {
	await app.stop();
}
