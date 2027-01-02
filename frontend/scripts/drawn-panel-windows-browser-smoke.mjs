// A panel in a window of its own is drawn by the page that opened it: it is there at once, nothing signs in or connects
// again, and what opens in it (menus, tips, questions, notes at the edge, the palette) opens there and not in the main window.
// It goes on while the main window sleeps, and it goes with it. What was typed is never lost.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startApp } from './signed-in-page.mjs';
import { personOnline } from './history-pages.mjs';

const app = await startApp(chromium);
const PICTURE = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAoAAAAKCAYAAACNMs+9AAAAFUlEQVR42mNk+M9Qz0AEYBxVSF+FAAhKDveksOjmAAAAAElFTkSuQmCC', 'base64');
try {
	const mira = await app.api.register('mira'), nora = await app.api.register('nora');
	const make = async (name, channel_type = 'text') => {
		const { status, body } = await app.api('/channels', { token: mira.token, body: { name, channel_type } });
		assert.ok(status < 300, `room ${name}: ${status}`);
		await app.api(`/channels/${body.id}/join`, { token: nora.token, body: {} });
		return body.id;
	};
	const harbour = await make('harbour'), workshop = await make('workshop');
	await make('handbook', 'wiki');
	await make('ideas', 'forum');
	const other = await personOnline(app.server.origin, nora, 'nora');
	for (let i = 0; i < 12; i++) await other.say(workshop, `line ${i}`);
	await other.say(workshop, 'see #harbour for that');

	const device = await app.device({ deviceScaleFactor: 1 });
	// A main window that sleeps gets no pictures of the screen. Playwright's windows are always awake, so this says it.
	await device.addInitScript(() => {
		const frame = window.requestAnimationFrame.bind(window), { get } = Object.getOwnPropertyDescriptor(Document.prototype, 'hidden');
		window.requestAnimationFrame = (run) => frame((at) => { if (!window.__asleep) run(at); });
		Object.defineProperty(Document.prototype, 'hidden', { configurable: true, get() { return Boolean(this.defaultView?.__asleep) || get.call(this); } });
		Object.defineProperty(Document.prototype, 'visibilityState', { configurable: true, get() { return this.hidden ? 'hidden' : 'visible'; } });
		// What a new window stands on before anything is drawn in it.
		const open = window.open;
		window.open = function (...words) { const made = open.apply(this, words); if (made) setTimeout(() => { window.__first = made.document.documentElement.style.backgroundColor; }); return made; };
	});
	const page = await app.tab(device, mira);
	const errors = [], sockets = [];
	page.on('pageerror', (error) => errors.push(error.message));
	page.on('websocket', (socket) => sockets.push(socket.url()));
	const row = (id) => page.locator(`[data-channel-id="${id}"]`).first();
	await row(harbour).click();
	await page.locator('.composer__input').first().waitFor();

	const opened = async (press) => {
		const [popup] = await Promise.all([page.waitForEvent('popup'), press()]);
		popup.setDefaultTimeout(10_000);
		popup.on('pageerror', (error) => errors.push(`panel: ${error.message}`));
		popup.on('websocket', (socket) => sockets.push(socket.url()));
		return popup;
	};
	const openRoom = () => opened(async () => {
		await row(workshop).click({ button: 'right' });
		await page.getByRole('menuitem', { name: /open in a new window/i }).click();
	});
	const closed = (popup) => popup.isClosed() || popup.waitForEvent('close').then(() => true);
	const lines = (popup) => popup.locator('.messages .message');
	const typed = (popup) => popup.locator('.composer__input');
	/** Shown in the panel's window, and the main one has none. */
	const onlyThere = async (popup, selector, what) => {
		await popup.locator(selector).first().waitFor();
		assert.equal(await page.locator(selector).count(), 0, `${what}: none in the main window`);
	};

	// --- it is there, and it is this page ------------------------------------------------------------------------------
	const before = sockets.length;
	let popup = await openRoom();
	await lines(popup).filter({ hasText: 'line 11' }).waitFor();
	assert.equal(popup.url(), 'about:blank', 'the page that opened it draws it');
	assert.equal(await popup.title(), '#workshop · Wabi');
	const stands = () => popup.locator('.detached').evaluate((one) => getComputedStyle(one).backgroundColor);
	assert.equal(await page.evaluate(() => window.__first), await stands(), 'no white flash before the first picture');
	// It goes again: the theme may change.
	await popup.waitForFunction(() => !document.documentElement.style.backgroundColor);
	await typed(popup).click();
	await popup.keyboard.type('written in the panel');
	await popup.keyboard.press('Enter');
	await lines(popup).filter({ hasText: 'written in the panel' }).waitFor();
	assert.equal(await typed(popup).inputValue(), '');
	await other.say(workshop, 'an answer');
	await lines(popup).filter({ hasText: 'an answer' }).waitFor();
	assert.deepEqual(sockets.slice(before), [], 'it connects nowhere');
	// As thin as a phone, and none: the keys of a computer are there, also when the main window is as thin.
	assert.ok(await popup.locator('.composer__tool').count() >= 2, 'the emoji key is there');
	await app.picture(popup, 'panel-window');

	// --- what opens, opens there ---------------------------------------------------------------------------------------
	const last = lines(popup).filter({ hasText: 'written in the panel' });
	await last.click({ button: 'right' });
	await onlyThere(popup, '[role="menu"]', 'a menu');
	await popup.keyboard.press('ArrowDown');
	assert.equal(await popup.evaluate(() => document.activeElement.getAttribute('role')), 'menuitem', 'the arrows walk in it');
	await popup.keyboard.press('Escape');
	await popup.locator('[role="menu"]').waitFor({ state: 'detached' });
	await last.click({ button: 'right' });
	await popup.getByRole('menuitem', { name: /^Delete/ }).first().click();
	await onlyThere(popup, '.w-dialog', 'a question');
	await popup.keyboard.press('Escape');
	await popup.locator('.w-dialog').waitFor({ state: 'detached' });
	await popup.locator('.composer__tool').last().hover();
	await onlyThere(popup, '.w-tip:not([hidden])', 'a tip');
	await popup.locator('.composer__tool').last().click();
	await onlyThere(popup, '.emoji-picker', 'the emoji');
	await popup.keyboard.type('pizza');
	await popup.locator('.emoji-item, .emoji-picker button[title*="pizza" i]').first().waitFor();
	await popup.keyboard.press('Enter');
	await popup.waitForFunction(() => /🍕|:pizza:/.test(document.querySelector('.composer__input').value));
	await typed(popup).fill('');
	await popup.keyboard.type('@no');
	await onlyThere(popup, '[role="listbox"]', 'suggestions');
	await popup.keyboard.press('Enter');
	assert.match(await typed(popup).inputValue(), /@nora/);
	await typed(popup).fill('');
	// A note at the edge shows where somebody is busy.
	await popup.evaluate(() => document.querySelector('.composer__input').focus());
	await page.evaluate(async () => (await import('/src/lib/toast.ts')).toast('said at the edge'));
	await onlyThere(popup, '.w-toast', 'a note');
	await page.evaluate(async () => (await import('/src/lib/toast.ts')).toasts.clear());
	// Marked words are found, so a right click on them offers to copy them.
	await last.locator('.markdown-content').selectText();
	assert.match(await page.evaluate(() => getSelection().toString()), /written in the panel/);
	await popup.evaluate(() => getSelection().removeAllRanges());

	// --- the look ------------------------------------------------------------------------------------------------------
	assert.equal(await stands(), await page.evaluate(() => { const one = document.body.appendChild(document.createElement('i')); one.style.background = 'var(--w-bg2)'; const { backgroundColor } = getComputedStyle(one); one.remove(); return backgroundColor; }));
	await page.evaluate(() => document.documentElement.style.setProperty('--w-bg2', 'rgb(250, 240, 230)'));
	await popup.waitForFunction(() => getComputedStyle(document.querySelector('.detached')).backgroundColor === 'rgb(250, 240, 230)');
	await page.evaluate(() => document.documentElement.style.removeProperty('--w-bg2'));

	// --- files ---------------------------------------------------------------------------------------------------------
	const chooser = popup.waitForEvent('filechooser');
	await popup.locator('.composer__tool').first().click();
	await popup.getByText(/Upload file/).first().click();
	await (await chooser).setFiles({ name: 'kiln.png', mimeType: 'image/png', buffer: PICTURE });
	await popup.locator('.staged-file').waitFor();
	await popup.evaluate(() => {
		const files = new DataTransfer();
		files.items.add(new File(['hello'], 'dropped.txt', { type: 'text/plain' }));
		for (const type of ['dragenter', 'dragover', 'drop']) document.querySelector('.messages').dispatchEvent(new DragEvent(type, { dataTransfer: files, bubbles: true, cancelable: true }));
	});
	await popup.getByText('dropped.txt').first().waitFor();
	await popup.locator('.composer__send').click();
	const sent = popup.locator('.messages .message img[src*="/uploads/"]');
	await sent.first().waitFor();
	await popup.waitForFunction(() => { const one = document.querySelector('.messages .message img[src*="/uploads/"]'); return one.complete && one.naturalWidth === 10; });
	assert.equal(await page.locator('.messages .message img[src*="/uploads/"]').count(), 0, 'only the panel shows that room');
	await sent.first().click();
	await onlyThere(popup, '[role="dialog"]', 'the picture, large');
	await app.picture(popup, 'panel-picture');
	await popup.keyboard.press('Escape');
	await popup.locator('[role="dialog"]').waitFor({ state: 'detached' });

	// --- the main window sleeps ----------------------------------------------------------------------------------------
	await page.evaluate(() => { window.__asleep = true; document.dispatchEvent(new Event('visibilitychange')); });
	assert.equal(await page.evaluate(() => document.hidden), false, 'somebody sees the panel');
	for (let i = 0; i < 4; i++) await other.say(workshop, `while it sleeps ${i}`);
	await lines(popup).filter({ hasText: 'while it sleeps 3' }).waitFor();
	await popup.waitForFunction(() => { const one = document.querySelector('.messages'); return one.scrollHeight - one.scrollTop - one.clientHeight < 40; });
	await page.evaluate(() => { window.__asleep = false; document.dispatchEvent(new Event('visibilitychange')); });

	// --- what belongs to the stage opens in the main window ------------------------------------------------------------
	await popup.keyboard.press('ControlOrMeta+k');
	await onlyThere(popup, '[data-jump-palette]', 'the palette');
	await popup.keyboard.press('Escape');
	await popup.locator('[data-jump-palette]').waitFor({ state: 'detached' });
	await row(workshop).click();
	await lines(page).filter({ hasText: 'line 11' }).waitFor();
	await popup.locator('.mention-token-channel').first().click();
	await page.waitForFunction(() => document.querySelector('.stream-start__title, .stage-a__title')?.textContent.includes('harbour'));
	assert.equal(popup.url(), 'about:blank', 'the panel stays what it is');
	assert.ok(await lines(popup).count() > 12);
	// A link to a page of Wabi would load a whole one in that window.
	await popup.evaluate(() => { const link = document.createElement('a'); link.href = '/?from=the-panel'; link.textContent = 'a page of Wabi'; document.querySelector('.detached__head').append(link); });
	await popup.getByText('a page of Wabi').click();
	await page.waitForURL(/from=the-panel/);
	assert.equal(popup.url(), 'about:blank');
	await popup.getByText('a page of Wabi').evaluate((link) => link.remove());

	// --- it goes, the words stay ---------------------------------------------------------------------------------------
	await typed(popup).fill('not finished yet');
	await popup.getByRole('button', { name: /beside/i }).click();
	await closed(popup);
	await page.waitForFunction(() => document.querySelector('.right-panel .composer__input')?.value === 'not finished yet');
	popup = await openRoom();
	await typed(popup).waitFor();
	assert.equal(await typed(popup).inputValue(), 'not finished yet');
	await page.locator('.right-panel .composer__input').waitFor({ state: 'detached' });
	// Asked for again, the one that is open comes forward.
	await row(workshop).click({ button: 'right' });
	await page.getByRole('menuitem', { name: /open in a new window/i }).click();
	await page.waitForTimeout(500);
	assert.equal(device.pages().length, 2, 'one window for one panel');
	// Loaded again by F5, it is back.
	await popup.evaluate(() => location.reload()).catch(() => undefined);
	await typed(popup).waitFor();
	await popup.waitForFunction(() => document.querySelector('.composer__input')?.value === 'not finished yet');
	await typed(popup).fill('closed by its X');
	await popup.close();
	popup = await openRoom();
	await typed(popup).waitFor();
	assert.equal(await typed(popup).inputValue(), 'closed by its X');
	// The main window holds those words, so loading it again asks first, and nothing goes when the answer is no.
	const [asked] = await Promise.all([page.waitForEvent('dialog'), page.evaluate(() => { setTimeout(() => location.reload()); })]);
	assert.equal(asked.type(), 'beforeunload');
	await asked.dismiss();
	await page.waitForTimeout(300);
	assert.equal(await typed(popup).inputValue(), 'closed by its X');
	await typed(popup).fill('');
	await page.reload();
	await closed(popup);
	await row(workshop).waitFor();
	popup = await openRoom();
	await lines(popup).first().waitFor();

	// --- every other panel ---------------------------------------------------------------------------------------------
	for (const id of ['users', 'dms', 'notes', 'scratchpad', 'planner-tasks', 'wiki', 'forum', 'map']) {
		const one = await opened(() => page.evaluate(async (id) => { await (await import('/src/lib/detachedPanels.ts')).openPanelWindow(id); }, id));
		await one.waitForFunction(() => document.querySelector('.detached__body')?.innerText.trim().length > 10 && !document.querySelector('.detached__body .w-loadline'));
		await app.picture(one, `panel-${id}`);
		await one.close();
	}

	// --- signed out ----------------------------------------------------------------------------------------------------
	await page.evaluate(async () => (await import('/src/lib/authSession.ts')).clearAuthSession?.());
	await closed(popup);
	assert.deepEqual(errors, []);
	console.log('PASS a panel’s window is drawn by the page that opened it');
	other.socket.close();
} catch (error) {
	await app.failed();
	throw error;
} finally {
	await app.stop();
}
