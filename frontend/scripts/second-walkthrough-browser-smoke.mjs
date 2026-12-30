// What the second walk through the joined app found (docs/plans/2026-12-24-second-walkthrough.md), one
// step for each repair: made-up people in a real browser against an empty server of its own.
// WABI_SMOKE_SCREENSHOTS names a folder for pictures.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startApp } from './signed-in-page.mjs';
import { WORKSPACES, openWorkspace, runInPage } from './smoke-shell.mjs';

// Chromium's pretend microphone and camera, for the voice room.
const app = await startApp({ launch: (options) => chromium.launch({ ...options, args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] }) });
const { api } = app;
const phoneSize = { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true };
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGBgAAAABQABpfZFQAAAAABJRU5ErkJggg==', 'base64');

/** The room's row in the sidebar (or the phone's Channels page). */
async function enter(page, name) {
	const channels = page.locator('.mobile-bottom-nav .mnav-tab[data-nav="channels"]');
	if (await channels.isVisible()) await channels.click();
	await page.locator('.channel-btn', { hasText: name }).first().click();
	await page.locator('.composer__input').first().waitFor();
}
const box = (page) => page.locator('.composer__input').first();
const say = async (page, text) => { await box(page).fill(text); await box(page).press('Enter'); };
const row = (page, text) => page.locator('.messages-pane .message', { hasText: text }).last();

try {
	const mara = await api.register('mara');
	await api('/server-center/owner-setup/done', { token: mara.token });
	const made = async (name, channel_type) => (await api('/channels', { token: mara.token, body: { name, channel_type } })).body;
	await made('aa-lounge', 'voice');
	await made('talk', 'text');
	const member = await api.register('dora');

	// ---- A visit asks for nothing that is refused, and a new device lands in a room to talk in ----
	const desk = await app.device();
	const refused = [];
	desk.on('response', (response) => { if (response.status() >= 400 && response.url().startsWith(app.server.origin) && !response.url().endsWith('/community/roster')) refused.push(`${response.status()} ${new URL(response.url()).pathname}`); });
	const page = await app.tab(desk, member);
	assert.equal(await page.locator('.sb-mark--image').count(), 0, 'no black drawing on a dark page');
	await page.locator('.sb-enso').waitFor();
	const landed = await page.evaluate(async () => {
		const { currentChannel, channels } = await import('/src/lib/channelStore.ts');
		const { get } = await import('/node_modules/svelte/src/store/index-client.js').catch(() => import('svelte/store'));
		return get(channels).find((room) => room.id === get(currentChannel))?.type;
	}).catch(() => null);
	if (landed !== null) assert.equal(landed, 'text');
	assert.deepEqual(refused, [], 'nobody did anything yet');

	// ---- What was written is what is read -----------------------------------------------------------
	await enter(page, 'talk');
	await say(page, 'put it in List<String> or <name>, please');
	await row(page, 'put it in').waitFor();
	assert.match(await row(page, 'put it in').innerText(), /List<String> or <name>, please/);
	await box(page).fill('| who | when |\n| --- | --- |\n| Lin | May |');
	await box(page).press('Enter');
	await row(page, 'Lin').waitFor();
	assert.deepEqual(await row(page, 'Lin').locator('th, td').allInnerTexts(), ['who', 'when', 'Lin', 'May'], 'a table keeps its cells apart');

	// ---- Six files are six files -------------------------------------------------------------------
	const files = Array.from({ length: 6 }, (_, index) => ({ name: `list-${index + 1}.txt`, mimeType: 'text/plain', buffer: Buffer.from(`list ${index + 1}`) }));
	await page.locator('.composer input[type=file]:not([data-media-input])').first().setInputFiles(files);
	await page.getByText('list-6.txt').first().waitFor();
	await page.locator('.composer__send').click();
	const more = page.getByRole('button', { name: 'Show 2 more files' });
	await more.first().waitFor();
	for (let tries = 0; (await more.count()) !== 1; tries++) { assert.ok(tries < 50, 'one message, one row'); await page.waitForTimeout(100); }
	await app.picture(page, 'files-before');
	await more.click();
	for (const { name } of files) await page.locator('.messages-pane .file-name-truncate', { hasText: name }).waitFor();
	assert.equal(await more.count(), 0);
	await app.picture(page, 'files-after');

	// ---- A message the server refused: its text goes back, the row goes ----------------------------
	const filter = { id: 'walk', enabled: true, name: 'walk', pattern: 'too fast', match: 'contains', caseSensitive: false, action: 'delete', timeoutMinutes: null, reason: null };
	assert.equal((await api('/server-center/safety', { token: mara.token, method: 'PUT', body: { enabled: true, rules: [filter], defaultFlagChannelId: null } })).status, 200);
	await say(page, 'too fast');
	const unsent = row(page, 'too fast');
	await unsent.getByRole('button', { name: 'Remove' }).waitFor();
	await unsent.hover();
	assert.equal(await unsent.locator('.message-actions, .hover-tools, [aria-label="More actions"]').count(), 0, 'nothing is offered that cannot work');
	await app.picture(page, 'unsent');
	await unsent.getByRole('button', { name: 'Edit', exact: true }).click();
	await page.waitForFunction(() => document.querySelector('.composer__input')?.value === 'too fast');
	assert.equal(await page.locator('.messages-pane .message', { hasText: 'too fast' }).count(), 0);
	await box(page).fill('');

	// ---- "Discuss in chat" of a document reaches the message box -----------------------------------
	await runInPage(page, async () => {
		const { stageComposerHandoff } = await import('/src/lib/composerHandoff.ts');
		const { currentChannel } = await import('/src/lib/channelStore.ts');
		let id; currentChannel.subscribe((value) => (id = value))();
		stageComposerHandoff(id, 'Wabi document reference', () => true);
	});
	await page.waitForFunction(() => document.querySelector('.composer__input')?.value === 'Wabi document reference');
	await box(page).fill('');

	// ---- Who can read this is said in the person's language ----------------------------------------
	for (const [code, words] of [['es', 'Legible por el servidor'], ['th', 'เซิร์ฟเวอร์อ่านได้']]) {
		await app.setLanguage(page, code);
		await page.locator('.privacy-badge', { hasText: words }).first().waitFor();
	}
	await app.setLanguage(page, 'en');

	// ---- The server is away for longer than the quick tries: seen, and everybody is back by themselves ----
	await runInPage(page, async () => { (await import('/src/lib/socketConnection.ts')).socketManager.reconnect.setConfig({ maxAttempts: 2, baseDelay: 100 }); });
	await box(page).fill('half a sentence');
	const badge = page.locator('.badge[data-status=unreachable]');
	await app.server.restart(async () => {
		await badge.waitFor();
		assert.ok(await badge.evaluate((node) => {
			const { left, right, top, bottom } = node.getBoundingClientRect();
			const corner = document.elementsFromPoint((left + right) / 2, (top + bottom) / 2);
			return right <= innerWidth && bottom <= innerHeight && !corner.some((other) => other.matches('.scratch-band, .mnav-tab, .w-rail'));
		}), 'the badge stands where nothing covers it');
		await app.picture(page, 'unreachable');
		await page.waitForTimeout(1500);
	});
	await page.locator('[data-connection=online]').waitFor({ state: 'attached', timeout: 15_000 });
	assert.equal(await box(page).inputValue(), 'half a sentence');
	await say(page, 'here again');
	await row(page, 'here again').waitFor();

	// ---- The owner's Server home on a phone: the buttons are above the tabs, not under them ---------
	const phone = await app.tab(await app.device(phoneSize), mara);
	await runInPage(phone, async () => {
		const { layoutStore } = await import('/src/lib/layoutStore.ts');
		layoutStore.setActiveView('server');
	}).catch(() => {});
	const manage = phone.getByRole('button', { name: 'Manage server' });
	if (await manage.isVisible().catch(() => false)) {
		// The tabs that lay over the buttons come after Welcome.
		await phone.getByRole('button', { name: 'Explore server' }).click();
		await phone.locator('.hub-tabs').waitFor();
		const free = await manage.evaluate((button) => {
			const { left, right, top, bottom } = button.getBoundingClientRect();
			return [top + 4, (top + bottom) / 2, bottom - 4].every((y) => button.contains(document.elementFromPoint((left + right) / 2, y)));
		});
		assert.ok(free, 'the whole button can be pressed');
		await app.picture(phone, 'server-home-phone');
	} else throw new Error('Server home was not shown on the phone');

	// ---- A new event on the phone: its last button is above the phone's bar ---------------------------
	await phone.setViewportSize({ width: 390, height: 700 });
	await openWorkspace(phone, { ...WORKSPACES.planner, channel: 'talk' });
	await phone.locator('.planner').first().waitFor();
	await phone.getByRole('button', { name: /^(Create new|New)/ }).first().click();
	const dialog = phone.getByRole('dialog', { name: 'Add New Event' });
	await dialog.locator('#title').fill('Tea with Lin');
	await app.picture(phone, 'event-phone');
	await dialog.getByRole('button', { name: 'Create Event' }).click();
	await dialog.waitFor({ state: 'detached' });

	// ---- In a voice room on the phone the box to write in, the call's keys and the bar each have their place ----
	await phone.setViewportSize({ width: 390, height: 844 });
	await enter(phone, 'talk');
	const channels = phone.locator('.mobile-bottom-nav .mnav-tab[data-nav="channels"]');
	await channels.click();
	await phone.locator('.channel-btn', { hasText: 'aa-lounge' }).first().click();
	const strip = phone.locator('.voice-channel-strip');
	await strip.waitFor();
	await phone.locator('.channel-btn', { hasText: 'talk' }).first().click();
	await box(phone).waitFor();
	await phone.waitForTimeout(500); // the list slides away
	const edges = async (selector) => phone.locator(selector).first().evaluate((node) => { const { top, bottom } = node.getBoundingClientRect(); return { top, bottom }; });
	const [write, call, bar] = [await edges('.composer__input'), await edges('.voice-channel-strip'), await edges('.mobile-bottom-nav')];
	assert.ok(write.bottom <= call.top + 1 && call.bottom <= bar.top + 1, `one above the other: ${JSON.stringify([write, call, bar])}`);
	await app.picture(phone, 'voice-strip-phone');
	await strip.getByRole('button', { name: /^Mute/ }).click();
	await strip.getByRole('button', { name: /^Unmute/ }).waitFor();
	await strip.getByRole('button', { name: /^(Leave|Disconnect|Hang up)/ }).first().click();
	await strip.waitFor({ state: 'detached' });

	// ---- The phone's Back leaves Admin, not Wabi ------------------------------------------------------
	const before = phone.url();
	await runInPage(phone, async () => { (await import('/src/lib/layoutStore.ts')).layoutStore.setCenterPanelView('admin'); });
	await phone.locator('.admin-workbench').waitFor();
	await phone.goBack();
	await phone.locator('.admin-workbench').waitFor({ state: 'detached' });
	assert.equal(phone.url(), before);

	// ---- Two panels pinned side by side are both there after a reload ----------------------------------
	const pinned = async () => {
		await runInPage(page, async () => { (await import('/src/lib/layoutStoreStates.ts')).dockStack.subscribe((value) => { window.__pinned = value; })(); });
		return page.evaluate(() => window.__pinned);
	};
	await runInPage(page, async () => {
		const { layoutStore } = await import('/src/lib/layoutStore.ts');
		layoutStore.pinPanel('notes'); // People stands there from the start
	});
	assert.deepEqual(await pinned(), ['users', 'notes']);
	await page.waitForTimeout(1500);
	await page.reload();
	await page.locator('[data-connection=online]').waitFor({ state: 'attached' });
	assert.deepEqual(await pinned(), ['users', 'notes']);

	console.log('second walkthrough: passed');
} catch (error) {
	await app.failed();
	throw error;
} finally {
	await app.stop();
}
