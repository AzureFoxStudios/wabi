// Real editors on an isolated Authority. Extra directory and large catalog entries
// are local UI fixtures, never writes to the server. No live credentials are used.
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { chromium } from 'playwright';
import { startApp } from './signed-in-page.mjs';
import { openWorkspace, openSettings, WORKSPACES } from './smoke-shell.mjs';

if (process.env.WABI_E2E_URL) throw new Error('Only a disposable local Authority is allowed');
const shots = await mkdtemp((process.env.WABI_E2E_SHOTS ?? tmpdir()) + '/wabi-suggestions-');
const app = await startApp(chromium);
const checks = [], errors = [];
const ok = message => { console.log('ok  ' + message); checks.push(message); };
let page;
const rows = () => page.locator('.suggestions [role="option"]');
const field = () => page.locator('.chat-container .composer__input');
const shot = name => page.screenshot({ path: shots + '/' + name + '.png' });
const error = failure => {
	errors.push(failure.message);
	console.error('browser', failure.stack || failure.message);
};
async function write(path, token, body) {
	const reply = await app.api(path, { token, body });
	assert(reply.status >= 200 && reply.status < 300, path + ' ' + reply.status);
	return reply.body;
}
async function open(person, guest = false) {
	const device = await app.device({ deviceScaleFactor: 1 });
	device.on('weberror', event => error(event.error()));
	page = await app.tab(device, person, { guest });
	await page.getByText('courtyard', { exact: true }).first().click();
	await field().waitFor();
}
async function off() {
	await page.context().close();
	page = undefined;
}

try {
	const owner = await app.api.register('cashmere');
	await write('/admin/policies/auth_policy', owner.token, { mode: 'open', allowGuest: true, allowRegister: true, emailVerifyRequired: false });
	await write('/channels', owner.token, { name: 'courtyard', channel_type: 'text' });
	await write('/server-center/reception/complete', owner.token, {});
	const visitor = await write('/auth/guest', null, { username: 'visitor' });
	await open({ id: visitor.user.id, name: visitor.user.username, token: visitor.accessToken, refresh: visitor.refreshToken ?? '', origin: app.server.origin }, true);
	await page.evaluate(async () => {
		const { serverMembers } = await import('/src/lib/presenceIdentity.ts');
		const { nameMembers, mergeVisibleMembers } = await import('/src/lib/guestMemberVisibility.ts');
		const visiting = { dbUserId: 9800, id: 'user-9800', username: 'PilotVisible', status: 'offline', color: '#123456' };
		serverMembers.update(entries => nameMembers(mergeVisibleMembers(entries, { members: [visiting] }),
			{ people: [{ dbUserId: 9801, username: 'PilotHidden' }] }));
	});
	await field().fill('@pilot');
	await rows().first().waitFor();
	assert.deepEqual(await rows().locator('.mention-label').allInnerTexts(), ['PilotVisible']);
	await page.evaluate(async () => {
		const { serverMembers } = await import('/src/lib/presenceIdentity.ts');
		const { hideMembers } = await import('/src/lib/guestMemberVisibility.ts');
		serverMembers.update(entries => hideMembers([], entries, { dbUserIds: [9800] }).serverMembers);
	});
	await rows().first().waitFor({ state: 'hidden' });
	assert.equal(await field().inputValue(), '@pilot');
	ok('a guest never sees name-only records, and an open mention list responds to a change of access');
	await off();

	await open(owner);
	const picker = page.locator('.emoji-picker');
	const showPicker = async () => {
		await page.locator('.chat-container .composer').getByRole('button', { name: /add emoji/i }).click();
		await picker.locator('.emoji-btn').first().waitFor();
	};
	const catalogSize = await page.evaluate(async () => {
		const { ensureEmojisLoaded, emojis } = await import('/src/lib/emoji-store.ts');
		await ensureEmojisLoaded();
		const generate = type => Array.from({ length: 10000 }, (_, n) => {
			const name = 'sample_' + type + '_' + String(n).padStart(5, '0');
			return { id: name, name, category: 'Test', url: '/stickers/parcel-pals/heart.webp', type, source: 'custom', isCustom: true };
		});
		let count;
		emojis.update(current => {
			const next = [...current, ...generate('emoji'), ...generate('sticker')];
			count = next.length;
			return next;
		});
		return count;
	});
	assert(catalogSize >= 24284);
	await showPicker();
	const search = picker.locator('input[type=search]');
	const results = picker.locator('.emoji-btn');
	const jumpTo = async id => {
		await picker.locator('[data-jump="' + id + '"]').click();
		const heading = picker.locator('[data-section="' + id + '"]');
		await heading.waitFor();
		const top = (await heading.boundingBox()).y - (await picker.locator('.emoji-grid').boundingBox()).y;
		assert(top >= -1 && top < 18, 'Jump to ' + id + ' at ' + top);
	};
	await jumpTo('flags');
	assert.equal(await picker.locator('[data-section=flags] h3').innerText(), 'Flags');
	await shot('00-flags');
	await jumpTo('smileys');
	const face = picker.locator('.emoji-btn[title^="grinning face"]').first();
	await face.hover();
	const faceY = (await face.boundingBox()).y;
	await face.locator('..').locator('.favorite-btn').click();
	assert(Math.abs((await face.boundingBox()).y - faceY) <= 2);
	await jumpTo('favorites');
	await jumpTo('community');
	await search.fill('thumbsup_tone3');
	await page.waitForFunction(() => document.querySelector('.emoji-btn')?.textContent.includes('👍🏽'));
	await search.press('Escape');
	await picker.locator('[data-jump=flags]').waitFor();
	ok('section jumps work across ten thousand custom rows, a favorite stays in place and tones remain searchable');

	// Skin tones wait behind their sign. When they open or close, the chosen emoji and the focus stay with what they stand on.
	await search.fill('heart');
	const hands = picker.locator('.emoji-btn[title^="heart hands"]'), chosen = picker.locator('.emoji-btn.active');
	const arrowOf = title => picker.locator('.emoji-cell').filter({ has: page.locator('.emoji-btn[title^="' + title + '"]') }).locator('.tones-btn');
	const focusedOn = title => page.waitForFunction(title => {
		const cell = document.activeElement?.closest('.emoji-cell');
		return document.activeElement?.matches('.tones-btn') && cell.querySelector('.emoji-btn').title.startsWith(title);
	}, title);
	const handsAre = count => page.waitForFunction(count => document.querySelectorAll('.emoji-btn[title^="heart hands"]').length === count, count);
	await arrowOf('heart hands').waitFor();
	assert.equal(await hands.count(), 1, 'one hand sign');
	assert.equal(await picker.locator('.emoji-btn[title*="skin tone"]').count(), 0, 'no hand and no couple in other tones beside the plain one');
	await search.press('ArrowDown');
	await search.press('ArrowDown');
	const mine = await chosen.getAttribute('title');
	assert.doesNotMatch(mine, /^heart hands/);
	await arrowOf('heart hands').click();
	await handsAre(6);
	await focusedOn('heart hands');
	assert.equal(await chosen.getAttribute('title'), mine, 'the chosen emoji moved on when tones opened');
	await arrowOf('love-you gesture').click();
	await handsAre(1);
	await focusedOn('love-you gesture');
	assert.equal(await chosen.getAttribute('title'), mine);
	await page.keyboard.press('Escape');
	await page.waitForFunction(() => !document.querySelector('.tones-btn[aria-expanded=true]'));
	await focusedOn('love-you gesture');
	assert.equal(await search.inputValue(), 'heart', 'Escape closes the tones first');
	await page.keyboard.press('ArrowRight');
	await page.waitForFunction(() => document.activeElement?.matches('.emoji-btn'));
	await search.press('Escape');
	await picker.locator('[data-jump=flags]').waitFor();
	// A couple has 25 tones, so three rows and more go when a later sign opens. That one has to stay under the pointer.
	const far = await page.evaluate(async () => {
		const { emojis } = await import('/src/lib/emoji-store.ts');
		const { filterEmojiLibrary, skinTones } = await import('/src/lib/emoji-library.ts');
		let all; emojis.subscribe(value => all = value)();
		const tones = skinTones(all);
		for (const query of ['hand', 'person', 'woman', 'man']) {
			const found = filterEmojiLibrary(all, { mode: 'emoji', collection: 'all', query });
			const couple = found.findIndex(emoji => tones(emoji).length > 20);
			const later = found.findIndex((emoji, at) => couple >= 0 && at > couple && at >= 40 && tones(emoji).length);
			if (later > 0 && found.length > later + 60) return { query, couple, later, tones: tones(found[couple]).length };
		}
	});
	assert(far, 'no search has a couple and a sign far behind it');
	await search.fill(far.query);
	const cells = picker.locator('.emoji-grid'), arrowAt = at => picker.locator('[data-tones="' + at + '"]');
	const bring = async at => {
		for (let step = 0; step < 200 && !await arrowAt(at).count(); step++) await cells.evaluate(grid => new Promise(done => { grid.scrollTop += 100; requestAnimationFrame(() => requestAnimationFrame(done)); }));
		await arrowAt(at).evaluate(button => { const grid = button.closest('.emoji-grid'); grid.scrollTop += button.getBoundingClientRect().y - grid.getBoundingClientRect().y - 120; });
	};
	await bring(far.couple);
	await arrowAt(far.couple).click();
	await bring(far.later + far.tones);
	const laterY = (await arrowAt(far.later + far.tones).boundingBox()).y;
	await arrowAt(far.later + far.tones).click();
	await page.waitForFunction(at => document.activeElement?.matches('[data-tones="' + at + '"][aria-expanded=true]'), far.later);
	const movedBy = (await arrowAt(far.later).boundingBox()).y - laterY;
	assert(Math.abs(movedBy) <= 2, 'the sign moved by ' + movedBy + ' px as the tones above it closed');
	await search.press('Escape');
	await search.press('Escape');
	await picker.locator('[data-jump=flags]').waitFor();
	ok('a sign comes once, its skin tones open behind it, and neither the chosen emoji nor the focus slips');
	const limits = [];
	for (const type of ['emoji', 'sticker']) {
		if (type === 'sticker') await picker.getByRole('tab', { name: 'Stickers' }).click();
		const query = 'sample_' + type;
		const firstPaint = await search.evaluate(async (input, term) => {
			const start = performance.now();
			input.value = term;
			input.dispatchEvent(new InputEvent('input', { bubbles: true }));
			await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
			return +(performance.now() - start).toFixed(1);
		}, query);
		await results.first().waitFor();
		const atStart = await results.count();
		assert(atStart > 0 && atStart < 140);
		await results.first().press('End');
		const last = picker.locator('.emoji-btn[data-index="9999"]');
		await last.waitFor();
		assert(await last.evaluate(node => document.activeElement === node));
		assert((await picker.locator('.emoji-grid').evaluate(grid => grid.scrollTop)) > 2000);
		const atEnd = await results.count();
		assert(atEnd < 140);
		await search.fill(query + '_07654');
		await page.waitForFunction(() => document.querySelectorAll('.emoji-btn').length === 1);
		assert.match(await results.first().getAttribute('title'), /07654/);
		limits.push({ type, catalogSize, matches: 10000, atStart, atEnd, firstSearchTwoFramesMs: firstPaint });
	}
	await picker.getByRole('button', { name: 'Close', exact: true }).click();
	ok('ten thousand results in either grid stay bounded and reach the last cell with End');
	console.log(JSON.stringify({ limits }));

	await field().fill(':jo');
	await rows().first().waitFor();
	await field().evaluate(input => input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true })));
	await rows().first().waitFor({ state: 'hidden' });
	await field().evaluate(input => input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true })));
	await rows().first().waitFor();
	await field().press('ArrowLeft');
	await rows().first().waitFor({ state: 'hidden' });
	await field().fill('literal');
	await page.keyboard.press('Control+k');
	const jump = page.locator('.jump__input');
	await jump.fill('#court');
	const target = page.getByRole('option').filter({ hasText: 'courtyard' }).first();
	await target.waitFor();
	await jump.press('ArrowDown');
	await jump.press('Escape');
	if (await jump.isVisible()) await jump.press('Escape');
	await jump.waitFor({ state: 'hidden' });
	assert.equal(await field().inputValue(), 'literal');
	ok('composition closes the popup until compositionend, moving the caret dismisses it, and jump navigation keeps the draft');

	// The current Authority has an empty places endpoint. Exercise the real
	// Glance view with enough fixture rows to push an exact match past its cap.
	const places = [
		...Array.from({ length: 16 }, (_, i) => ({ id: 'annex-' + i, name: 'Atrium annex ' + i })),
		{ id: 'east', name: 'Atrium', aliases: ['courtyard'] }
	];
	const placeFixture = route => route.fulfill({ json: { places } });
	await page.route('**/api/places', placeFixture);
	await page.evaluate(async () => (await import('/src/lib/glance.ts')).openGlance({ kind: 'place', placeId: 'annex-0' }));
	const placeField = page.locator('.compact-map-search input');
	await placeField.fill('atrium');
	await rows().first().waitFor();
	assert.equal(await rows().count(), 12);
	assert.equal(await rows().first().locator('.mention-label').innerText(), 'Atrium');
	await placeField.press('Escape');
	await rows().first().waitFor({ state: 'hidden' });
	assert.equal(await placeField.inputValue(), 'atrium');
	await placeField.press('ArrowDown');
	await rows().first().waitFor();
	await placeField.press('Tab');
	await page.locator('.compact-active-place strong').filter({ hasText: /^Atrium$/ }).waitFor();
	assert.equal(await placeField.inputValue(), '');
	await placeField.press('Escape');
	await placeField.waitFor({ state: 'hidden' });
	await page.unroute('**/api/places', placeFixture);
	assert.equal(await field().inputValue(), 'literal');
	ok('the compact map ranks exact place names before its cutoff, Escape dismisses only the list and Tab selects by id');


	// Exercise the shipped Games dialog without connecting any external account.
	const games = ['Sky bridge', 'Skylight', 'Sky'].map((title, i) => ({ key: 'steam:' + (i + 1), title }));
	const samples = {
		'games/me': { revision: 'one', entries: [], steamId: '76560000000000000', showSteamLink: false },
		'steam/capabilities': { enabled: true, library: true, linking: false, search: true },
		'steam/library': { availability: 'available', games },
		'games/search?*': { enabled: true, games: [games[2], { key: 'steam:4', title: 'Skyward' }] }
	};
	for (const [path, json] of Object.entries(samples)) await page.route('**/api/' + path, route => route.fulfill({ json }));
	await page.evaluate(async () => (await import('/src/lib/games/navigation.ts')).openGames({ tab: 'board' }));
	const board = page.locator('section.games');
	const title = board.getByRole('combobox');
	const found = board.getByRole('option');
	await title.fill('sky');
	await found.filter({ hasText: 'Skyward' }).waitFor();
	const names = (await found.locator('strong').allInnerTexts()).map(name => name.trim());
	assert.deepEqual(names.slice(0, 4), ['Sky', 'Sky bridge', 'Skylight', 'Skyward']);
	await title.press('Escape');
	await found.first().waitFor({ state: 'hidden' });
	assert.equal(await title.inputValue(), '');
	await title.fill('sky');
	await found.filter({ hasText: 'Skyward' }).waitFor();
	await title.press('ArrowDown');
	await title.press('Enter');
	await board.locator('.list h4').getByText('Sky bridge', { exact: true }).waitFor();
	assert.equal(await title.inputValue(), '');
	assert.equal(await board.locator('.rule .w-count').innerText(), '1');
	await board.getByRole('button', { name: 'Discard', exact: true }).click();
	await page.keyboard.press('Escape');
	await board.waitFor({ state: 'hidden' });
	for (const path of Object.keys(samples)) await page.unroute('**/api/' + path);
	ok('Games ranks your own library and the store as one list, Escape clears only the words, and Enter adds the game');

	await page.evaluate(async () => {
		window.closeHistoryFixture = (await import('/src/lib/suggestions/history.fixture.ts')).openHistory();
	});
	const path = page.locator('dialog .hb-path input');
	await path.fill('docs/');
	await rows().first().waitFor();
	assert.deepEqual(await rows().locator('.mention-label').allInnerTexts(),
		['docs/notes.md', 'docs/introduction.md', 'old/docs/notes.md']);
	await path.press('Tab');
	assert.equal(await path.inputValue(), 'docs/notes.md');
	await path.fill('intro');
	await rows().first().click();
	assert.equal(await path.inputValue(), 'docs/introduction.md');
	assert.equal(await page.evaluate(() => window.closeHistoryFixture()), 0);
	ok('Lore history accepts paths on Tab and click without submitting its form or contacting a Lore service');

	const settings = await openSettings(page, 'Notifications');
	const settingsInput = settings.locator('.settings-search input');
	await settingsInput.fill('appear');
	await rows().first().waitFor();
	await shot('01-settings');
	await settingsInput.press('Tab');
	await rows().first().waitFor({ state: 'hidden' });
	await settings.getByRole('tab', { name: 'Appearance', exact: true, selected: true }).waitFor();
	await settingsInput.fill('zzzznoresult');
	await rows().first().waitFor();
	assert.equal(await rows().first().getAttribute('aria-disabled'), 'true');
	await settingsInput.press('Escape');
	assert.equal(await settingsInput.inputValue(), '');
	assert(await settings.isVisible());
	await page.keyboard.press('Escape');
	await settings.waitFor({ state: 'hidden' });
	ok('settings uses the shared combobox, Tab opens the result and Escape clears a no-result request first');

	await openWorkspace(page, WORKSPACES.notes);
	await page.locator('.stage-bar').getByRole('button', { name: 'New note', exact: true }).click();
	const notes = page.locator('.chat-surface').getByRole('textbox', { name: 'Note text', exact: true });
	await notes.click();
	await notes.pressSequentially('Note :joy', { delay: 45 });
	await rows().first().waitFor();
	await notes.press('Enter');
	assert.match(await notes.innerText(), /Note 😂/);
	await notes.pressSequentially('[[draft :hea', { delay: 25 });
	assert.equal(await rows().count(), 0);
	await notes.press('Escape');
	ok('Notes accepts an emote without competing with the existing note-link editor');

	const workspace = tool => page.evaluate(async tool => (await import('/src/lib/workspaces/bridge.ts')).openWorkspace(tool), tool);
	await workspace('documents');
	await page.getByRole('button', { name: 'New document', exact: true }).first().click();
	const doc = page.locator('.chat-surface .cm-content:visible').first();
	await doc.click();
	await doc.pressSequentially('Document :skul', { delay: 40 });
	await rows().first().waitFor();
	await shot('02-document');
	await doc.press('Tab');
	assert.match(await doc.innerText(), /Document 💀/);
	await doc.pressSequentially('#court', { delay: 40 });
	await rows().first().click();
	assert.match(await doc.innerText(), /Document 💀 #courtyard/);
	ok('the collaborative document editor accepts both emote and channel completions');

	await workspace('sheets');
	const enable = page.getByRole('button', { name: 'Turn on Sheets', exact: true });
	const create = page.getByRole('button', { name: 'New spreadsheet', exact: true }).first();
	await enable.or(create).first().waitFor();
	if (await enable.isVisible()) await enable.click();
	await create.click();
	const formula = page.getByLabel('Cell value or formula', { exact: true });
	await formula.fill('=SUM');
	await rows().first().waitFor();
	await shot('03-sheet');
	await formula.press('Tab');
	assert.match(await formula.inputValue(), /^=SUM\(/);
	await formula.fill('=SUM(2,3)');
	await formula.press('Enter');
	await page.locator('.sheet-grid td').filter({ hasText: /^5$/ }).first().waitFor();
	ok('spreadsheet formula choices use the same list, while Enter keeps the spreadsheet commit action');
	assert.deepEqual(errors, []);
	await writeFile(shots + '/report.json', JSON.stringify({ checks, limits, errors }, null, 2));
	console.log(JSON.stringify({ shots }));
} catch (cause) {
	console.log(JSON.stringify({ shots, errors }));
	if (page) await shot('failure').catch(() => {});
	throw cause;
} finally {
	await app.stop();
}
