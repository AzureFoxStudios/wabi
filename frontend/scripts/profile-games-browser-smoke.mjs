// Games, covers and badges on a profile page, in the real app against an empty server of its own.
// The search asks Steam's real store (no account, no key), so this needs the internet. What needs a Steam
// key, the library and the achievements, is answered by this script in the browser's place.
// Run from frontend, after a static build: node scripts/profile-games-browser-smoke.mjs
// WABI_PROFILE_SHOTS=<folder> keeps pictures of the screen there.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright';
import { emptyServer } from './disposable-server.mjs';
import { waitForAppShell } from './smoke-shell.mjs';

// WABI_PROFILE_GAMES=off runs with the search switched off, =away with a Steam that cannot be reached:
// then a game must go on by its name alone, without a long wait.
const without = process.env.WABI_PROFILE_GAMES;
const { origin, stop } = await emptyServer({ env: without === 'off' ? { WABI_GAME_SEARCH_ENABLED: '0' } : without === 'away' ? { HTTPS_PROXY: 'http://10.255.255.1:9' } : {} });
async function call(path, method = 'GET', body, person) {
	const response = await fetch(`${origin}/api${path}`, {
		method, headers: { 'Content-Type': 'application/json', ...(person ? { Authorization: `Bearer ${person.accessToken}` } : {}) },
		body: body ? JSON.stringify(body) : undefined
	});
	const text = await response.text();
	assert.ok(response.ok, `${method} ${path}: ${response.status} ${text}`);
	return text ? JSON.parse(text) : null;
}
const register = username => call('/auth/register', 'POST', { username, password: 'Disposable-Profile-2026!' });
const boardOf = person => call('/games/me', 'GET', undefined, person);

const browser = await chromium.launch({ headless: process.env.WABI_SMOKE_HEADLESS === '1', executablePath: process.env.WABI_SMOKE_CHROMIUM_PATH });
const errors = [], elsewhere = [];
let shots = 0;
const picture = async (page, name) => {
	if (process.env.WABI_PROFILE_SHOTS) await page.screenshot({ path: `${process.env.WABI_PROFILE_SHOTS}/games-${++shots}-${name}.png` });
};
async function signedIn(person, viewport = { width: 1440, height: 900 }) {
	const page = await (await browser.newContext({ viewport })).newPage();
	page.setDefaultTimeout(20000);
	page.on('pageerror', error => errors.push(error.message));
	page.on('request', request => { if (/steam/i.test(new URL(request.url()).host)) elsewhere.push(request.url()); });
	await page.addInitScript(({ origin, person }) => {
		const scope = encodeURIComponent(origin);
		sessionStorage.setItem(`wabi_auth_token:${scope}`, person.accessToken);
		localStorage.setItem(`wabi_username:${scope}`, person.user.username);
		localStorage.setItem(`wabi_db_user_id:${scope}`, String(person.user.id));
		localStorage.setItem('notificationsEnabled', 'false');
	}, { origin, person });
	await page.goto(origin);
	await waitForAppShell(page);
	return page;
}
const card = page => page.locator('.popout-container');
async function visit(page, name) {
	const row = page.locator('.prow-shell').filter({ hasText: name }).locator('.prow').first();
	if (!(await row.isVisible())) await page.getByRole('button', { name: 'People', exact: true }).or(page.getByRole('tab', { name: 'People', exact: true })).first().click();
	await row.click();
	await card(page).locator('.pop-open').click();
	await card(page).locator('.pp').waitFor();
}
const block = (page, type) => page.locator(`.pp-block[data-type="${type}"]`);
const press = (page, name) => page.getByRole('button', { name, exact: true }).last().click();
const saved = page => page.locator('.pp-save').waitFor({ state: 'hidden' });
const onSteam = place => place.getByRole('option').filter({ has: place.page().getByText('On Steam', { exact: true }) }).first();
/** Covers that are pictures and not drawings. */
const realCovers = (place, count) => place.page().waitForFunction(({ at, count }) => {
	const images = [...document.querySelectorAll(at)];
	return images.length >= count && images.every(image => image.naturalWidth > 0);
}, { at: '.pp-block[data-type="games"] .pp-cover img', count });

try {
	const [owner, maker] = [await register('games_owner'), await register('games_maker')];
	const mine = await signedIn(maker);

	// Type the name, press Enter: the game, with its own cover, on the page.
	await visit(mine, 'games_maker');
	await press(mine, 'Start empty');
	await mine.locator('.pp-add__kinds button').filter({ hasText: 'Favorite games' }).click();
	const find = block(mine, 'games').getByRole('combobox');
	if (without) {
		for (const name of ['Balatro', 'Hades', 'Celeste']) {
			const from = Date.now();
			await find.fill(name);
			await block(mine, 'games').getByRole('option').filter({ hasText: `Add “${name}”` }).waitFor();
			await find.press('Enter');
			await block(mine, 'games').locator('.pp-cover__title').filter({ hasText: name }).waitFor();
			console.log(`${name} by its name alone: ${Date.now() - from} ms`);
			assert.ok(Date.now() - from < 2500, 'no long wait');
		}
		await picture(mine, `without-${without}`);
		await press(mine, 'Save page');
		await saved(mine);
		assert.deepEqual((await boardOf(maker)).entries.map(({ title }) => title), ['Balatro', 'Hades', 'Celeste']);
		assert.deepEqual(errors, []);
		await browser.close();
		await stop();
		console.log(`Profile games without the search (${without}): adding by name works.`);
		process.exit(0);
	}
	await find.fill('balatro');
	await onSteam(block(mine, 'games')).waitFor();
	await mine.waitForTimeout(600);
	await picture(mine, 'search');
	await find.press('Enter');
	// Enter right after typing waits for the answer and still takes the game, not the words.
	await find.fill('stardew valley');
	await find.press('Enter');
	await block(mine, 'games').locator('.pp-cover__title').filter({ hasText: 'Stardew Valley' }).waitFor();
	// One that Steam does not have goes on with a drawn cover.
	await find.fill('Super Mario Kart 8 at Ana’s');
	await block(mine, 'games').getByRole('option').filter({ hasText: 'Add “' }).click();
	await realCovers(block(mine, 'games'), 2);
	await picture(mine, 'picked');
	assert.deepEqual((await boardOf(maker)).entries, [], 'nothing is saved before Save');

	// Order, note and Join, then off again.
	await block(mine, 'games').locator('.pp-cover').filter({ hasText: 'Stardew Valley' }).click();
	await press(mine, 'Move earlier');
	await block(mine, 'games').getByLabel('Note').fill('Year 4');
	await block(mine, 'games').getByRole('switch', { name: 'Others can join' }).click();
	await picture(mine, 'options');
	await block(mine, 'about').locator('textarea').fill('Hi');
	await press(mine, 'Save page');
	await saved(mine);
	const { entries } = await boardOf(maker);
	assert.deepEqual(entries.map(({ key }) => key.replace(/^local:.*/, 'local')), ['steam:413150', 'steam:2379780', 'local']);
	assert.deepEqual([entries[0].title, entries[0].note, entries[0].invitations, entries[0].visibility], ['Stardew Valley', 'Year 4', true, 'server']);
	await picture(mine, 'saved');

	// A visitor sees the same covers, from this server.
	const visitor = await signedIn(owner);
	await visit(visitor, 'games_maker');
	await realCovers(block(visitor, 'games'), 2);
	assert.equal(await block(visitor, 'games').locator('.pp-cover').count(), 3);
	assert.equal(await block(visitor, 'games').getByRole('button', { name: 'Edit' }).count(), 0);
	await picture(visitor, 'visitor');

	// "Edit" on the block leads straight to the search, and Discard leaves everything as it was.
	await block(mine, 'games').getByRole('button', { name: 'Edit' }).click();
	await block(mine, 'games').getByRole('button', { name: 'Remove Balatro' }).click();
	await press(mine, 'Discard changes');
	await mine.locator('.base-modal-layer').getByRole('button', { name: 'Discard changes', exact: true }).click();
	await saved(mine);
	assert.equal((await boardOf(maker)).entries.length, 3);

	await card(mine).getByRole('button', { name: 'Close' }).first().click();
	await card(mine).waitFor({ state: 'hidden' });

	// The Games window finds games too; there a game starts private.
	await mine.evaluate(() => window.dispatchEvent(new CustomEvent('wabi:open-settings', { detail: { tab: 'games' } })));
	await mine.getByRole('button', { name: 'Open board' }).click();
	const games = mine.locator('.games');
	await games.getByRole('combobox').fill('hades');
	await onSteam(games).waitFor();
	await picture(mine, 'window-search');
	await games.getByRole('combobox').press('Enter');
	await games.locator('article').filter({ hasText: 'Hades' }).filter({ hasText: 'Only me' }).waitFor();
	await picture(mine, 'window');
	await games.getByRole('button', { name: 'Save changes' }).click();
	await games.locator('.save').waitFor({ state: 'hidden' });
	assert.equal((await boardOf(maker)).entries.find(({ title }) => title === 'Hades')?.visibility, 'private');

	// Connecting Steam: one click opens Steam in a tab, and the window finishes by itself. Steam and the three
	// answers around it are stand-ins; the last page is the server's own, with its script and its policy.
	const joining = await signedIn(maker), steps = [];
	const source = await readFile(new URL('../../core/crates/wabi-server/src/api/steam.rs', import.meta.url), 'utf8');
	const last = source.slice(source.indexOf('fn callback_page')).match(/format!\("([^]*?)<\/html>"\)/)[1].replace(/\\\n\s*/g, '').replaceAll('{{', '\u0001').replaceAll('}}', '\u0002')
		.replaceAll('{steam_id}', '76561197960435530').replaceAll('{ticket}', 'a'.repeat(64)).replaceAll('{receipt}', 'b'.repeat(64)).replaceAll('{once}', 'c'.repeat(64)).replaceAll('\u0001', '{').replaceAll('\u0002', '}');
	const policy = source.match(/format!\("(default-src 'none';[^"]*)"\)/)[1].replace('{once}', 'c'.repeat(64));
	const around = joining.context();
	await around.route('**/api/steam/capabilities', route => route.fulfill({ json: { enabled: true, linking: true, library: false, search: true, achievements: false, badgesBlock: true, liveActivity: false, sessionJoining: false } }));
	await around.route('**/api/steam/link/start', route => route.fulfill({ json: { ticket: 'a'.repeat(64), proof: 'd'.repeat(64), authorizeUrl: 'https://steamcommunity.com/openid/login?x=1', expiresIn: 600 } }));
	await around.route('https://steamcommunity.com/**', route => { steps.push('steam'); return route.fulfill({ contentType: 'text/html', body: `<script>location.replace('${origin}/api/steam/link/callback?ticket=${'a'.repeat(64)}')</script>` }); });
	await around.route('**/api/steam/link/callback**', route => route.fulfill({ contentType: 'text/html; charset=utf-8', headers: { 'content-security-policy': policy }, body: last }));
	await around.route('**/api/steam/link/complete', async route => {
		steps.push(route.request().postDataJSON());
		const now = await boardOf(maker);
		await route.fulfill({ json: { revision: now.revision, entries: now.entries, showSteamLink: false, steamId: '76561197960435530' } });
	});
	await joining.evaluate(() => window.dispatchEvent(new CustomEvent('wabi:open-settings', { detail: { tab: 'games' } })));
	await joining.getByRole('button', { name: 'Open Steam' }).click();
	const [tab] = await Promise.all([around.waitForEvent('page'), joining.locator('.games button.steam').click()]);
	await joining.locator('.games').getByText('Steam connected').first().waitFor();
	await tab.getByText('You can close this tab.').waitFor();
	assert.deepEqual(steps, ['steam', { ticket: 'a'.repeat(64), proof: 'd'.repeat(64), receipt: 'b'.repeat(64) }]);
	await picture(joining, 'steam-connected');
	elsewhere.length = 0;

	// With Steam connected: suggestions by play time, and achievements. The answers are made up here.
	const library = [['steam:646570', 'Slay the Spire', 48000], ['steam:1145360', 'Hades', 9120], ['steam:367520', 'Hollow Knight', 4300], ['steam:105600', 'Terraria', 90]].map(([key, title, minutes]) => ({ key, title, minutes }));
	const haves = [{ app: 646570, id: 'A', name: 'Ascend 20', text: 'Beat Ascension 20.', icon: '', game: 'Slay the Spire', rare: 34, proof: 'x' }, { app: 646570, id: 'B', name: 'The Guardian', text: 'Beat the Guardian.', icon: '', game: 'Slay the Spire', rare: 610, proof: 'x' }];
	for (const [name, width, height] of [['wide', 1440, 900], ['phone', 390, 844]]) {
		const page = await signedIn(maker, { width, height });
		await page.route('**/api/steam/capabilities', route => route.fulfill({ json: { enabled: true, linking: true, library: true, search: true, achievements: true, badgesBlock: true, liveActivity: false, sessionJoining: false } }));
		await page.route('**/api/steam/library', route => route.fulfill({ json: { availability: 'available', games: library, suggested: library.map(({ key }) => key) } }));
		await page.route('**/api/steam/achievements', route => route.fulfill({ json: { availability: 'available', achievements: haves } }));
		await page.route('**/api/games/me', async route => {
			if (route.request().method() !== 'GET') return route.continue();
			const response = await route.fetch();
			await route.fulfill({ response, json: { ...(await response.json()), steamId: '76561197960435530' } });
		});
		// A phone gets there through Settings.
		if (name === 'wide') await visit(page, 'games_maker');
		else {
			await page.evaluate(() => window.dispatchEvent(new CustomEvent('wabi:open-settings', { detail: { tab: 'profile' } })));
			await page.getByRole('button', { name: 'Look', exact: true }).or(page.getByRole('tab', { name: 'Look', exact: true })).first().click();
			await page.getByRole('button', { name: 'Open page' }).click();
		}
		await page.getByRole('button', { name: 'Edit page' }).first().click();
		const shelf = block(page, 'games');
		await shelf.getByText('You play these the most').waitFor();
		await shelf.getByText('800 h').waitFor();
		await shelf.getByText('You play these the most').scrollIntoViewIfNeeded();
		await picture(page, `${name}-suggested`);
		await shelf.getByRole('button', { name: 'Add Slay the Spire' }).click();
		await shelf.locator('.pp-cover__title').filter({ hasText: 'Slay the Spire' }).waitFor();
		await page.locator('.pp-add__kinds button').filter({ hasText: 'Badges and achievements' }).click();
		const badges = block(page, 'badges');
		await badges.getByRole('button', { name: 'Slay the Spire' }).click();
		await badges.getByRole('button', { name: /Ascend 20/ }).click();
		await badges.getByRole('button', { name: 'Remove Ascend 20' }).waitFor();
		await badges.scrollIntoViewIfNeeded();
		await picture(page, `${name}-badges`);
		assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${name}: nothing sticks out`);
	}

	assert.deepEqual(errors, []);
	assert.deepEqual(elsewhere, [], 'no browser asked Steam for anything');
	console.log('Profile games: search, covers, order, save, visitor, Games window, suggestions and badges all work.');
} catch (error) {
	for (const [at, context] of browser.contexts().entries()) for (const page of context.pages()) await picture(page, `failed-${at}`).catch(() => {});
	throw error;
} finally {
	await browser.close();
	await stop();
}
