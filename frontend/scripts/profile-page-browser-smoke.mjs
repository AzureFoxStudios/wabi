// Profile pages in the real app against an empty server of its own, with made-up people:
// somebody builds a page and saves it, a visitor sees it and presses Join (which only types the message),
// two devices saving at once lose nothing, and staff can take a page down.
// Run from frontend, after a static build: node scripts/profile-page-browser-smoke.mjs
// WABI_PROFILE_SHOTS=<folder> keeps pictures of the screen there.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { emptyServer } from './disposable-server.mjs';
import { waitForAppShell } from './smoke-shell.mjs';

const { origin, stop } = await emptyServer();
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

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
const pageOf = (person, reader) => call(`/user/profile/${person.user.id}/page`, 'GET', undefined, reader).then(answer => answer.page);
const game = (key, title, more = {}) => ({ key, title, platform: 'PC', tags: [], note: '', rotation: false, favorite: false, invitations: false, visibility: 'server', ...more });

const browser = await chromium.launch({ headless: process.env.WABI_SMOKE_HEADLESS === '1', executablePath: process.env.WABI_SMOKE_CHROMIUM_PATH });
const errors = [];
let shots = 0;
const picture = async (page, name) => {
	if (process.env.WABI_PROFILE_SHOTS) await page.screenshot({ path: `${process.env.WABI_PROFILE_SHOTS}/profile-${++shots}-${name}.png` });
};
async function signedIn(person, viewport = { width: 1440, height: 900 }) {
	const page = await (await browser.newContext({ viewport })).newPage();
	page.setDefaultTimeout(20000);
	page.on('pageerror', error => errors.push(error.message));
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
/** Opens the big profile of somebody in the member list. */
async function visit(page, name) {
	const row = page.locator('.prow-shell').filter({ hasText: name }).locator('.prow').first();
	if (!(await row.isVisible())) await page.getByRole('button', { name: 'People', exact: true }).or(page.getByRole('tab', { name: 'People', exact: true })).first().click();
	await row.click();
	await card(page).locator('.pop-open').click();
	await card(page).locator('.pp').waitFor();
}
const leave = async page => {
	await card(page).getByRole('button', { name: 'Close' }).first().click();
	await card(page).waitFor({ state: 'hidden' });
};
const block = (page, type) => page.locator(`.pp-block[data-type="${type}"]`);
const press = (page, name) => page.getByRole('button', { name, exact: true }).last().click();
const confirm = (page, name) => page.locator('.base-modal-layer').getByRole('button', { name, exact: true }).click();
const saved = page => page.locator('.pp-save').waitFor({ state: 'hidden' });

try {
	const [owner, maker] = [await register('page_owner'), await register('page_maker')];
	const both = game('steam:570', 'Dota 2', { invitations: true });
	await call('/games/me', 'PUT', { revision: '0', entries: [both, game('local:00000000-0000-4000-8000-000000000001', 'Harbor Lights'), game('steam:440', 'Not for everyone', { visibility: 'private' })], showSteamLink: false }, maker);
	await call('/games/me', 'PUT', { revision: '0', entries: [both], showSteamLink: false }, owner);
	assert.equal(await pageOf(maker, owner), null);

	// Build a page: a starter, words, a picture, one more block.
	const mine = await signedIn(maker);
	await visit(mine, 'page_maker');
	await mine.locator('.pp-starter').filter({ hasText: 'Night market' }).click();
	await mine.getByLabel('Tagline').fill('Mostly here for co-op');
	await block(mine, 'about').locator('textarea').fill('Hey, I like <b>maps</b>.');
	await block(mine, 'pictures').locator('input[type=file]').setInputFiles({ name: 'map.png', mimeType: 'image/png', buffer: PNG });
	await block(mine, 'pictures').locator('img').waitFor();
	await mine.locator('.pp-add__kinds button').filter({ hasText: 'Favorite games' }).click();
	assert.equal(await pageOf(maker, owner), null, 'nothing is published before saving');
	await press(mine, 'Save page');
	await saved(mine);
	await picture(mine, 'own');
	const first = await pageOf(maker, owner);
	assert.equal(first.look, 'nganwat');
	assert.equal(first.headline, 'Mostly here for co-op');
	assert.deepEqual(first.blocks.map(({ type }) => type).sort(), ['about', 'games', 'pictures'], 'blocks left empty are not published');

	// A visitor sees it in its own look; markup stays text and empty blocks stay away.
	const visitor = await signedIn(owner);
	await visit(visitor, 'page_maker');
	await block(visitor, 'about').waitFor();
	assert.equal(await card(visitor).getAttribute('data-char'), 'nganwat');
	assert.match(await block(visitor, 'about').textContent(), /Hey, I like <b>maps<\/b>\./);
	assert.ok(await block(visitor, 'pictures').locator('img').evaluate(image => image.decode().then(() => true)), 'the uploaded picture shows');
	assert.equal(await block(visitor, 'now').count(), 0);
	const shelf = block(visitor, 'games');
	await shelf.getByText('You both have 1 game').waitFor();
	assert.equal(await shelf.locator('.pp-cover').count(), 2);
	assert.doesNotMatch(await card(visitor).textContent(), /Not for everyone/);
	await picture(visitor, 'visitor');

	// No Join on a game that is not open; on an open one it types the message and sends nothing.
	await shelf.locator('.pp-cover').filter({ hasText: 'Harbor Lights' }).click();
	assert.equal(await shelf.getByRole('button', { name: 'Join' }).count(), 0);
	await shelf.locator('.pp-cover').filter({ hasText: 'Dota 2' }).click();
	await shelf.getByRole('button', { name: 'Join' }).click();
	await card(visitor).waitFor({ state: 'hidden' });
	const field = visitor.locator('.composer__input:visible').filter({ visible: true });
	for (let tries = 0; tries < 100 && !(await field.evaluateAll(all => all.some(one => one.value === "Dota 2? I'm in."))); tries++) await visitor.waitForTimeout(100);
	await picture(visitor, 'join');
	assert.ok(await field.evaluateAll(all => all.some(one => one.value === "Dota 2? I'm in.")), 'the message is typed in');
	assert.equal(await visitor.locator('.message-text, .msg').filter({ hasText: "Dota 2? I'm in." }).count(), 0, 'and not sent');

	// Two devices: the later save is told, and keeps its words until its person decides.
	const other = await signedIn(maker);
	await visit(other, 'page_maker');
	for (const page of [mine, other]) await page.getByRole('button', { name: 'Edit page' }).first().click();
	await mine.getByLabel('Tagline').fill('From the first');
	await press(mine, 'Save page');
	await saved(mine);
	await other.getByLabel('Tagline').fill('From the second');
	await press(other, 'Save page');
	await other.getByText('You saved a newer one on another device.').waitFor();
	await picture(other, 'conflict');
	assert.equal(await other.getByLabel('Tagline').inputValue(), 'From the second');
	assert.equal((await pageOf(maker, owner)).headline, 'From the first');
	await press(other, 'Load the newer one');
	await other.locator('.pp-headline').filter({ hasText: 'From the first' }).waitFor();

	// Staff take the page down; the name and the rest of the profile stay.
	await visit(visitor, 'page_maker');
	await card(visitor).locator('.pop-actions__more').click();
	await visitor.getByRole('menuitem', { name: 'Remove profile page' }).click();
	await confirm(visitor, 'Remove page');
	await visitor.getByText('Page removed').waitFor();
	assert.equal(await pageOf(maker, owner), null);
	await block(visitor, 'about').waitFor({ state: 'detached' });
	assert.match(await card(visitor).textContent(), /page_maker/);
	await picture(visitor, 'removed');

	// The person can start again, and take their own page down.
	await other.reload();
	await waitForAppShell(other);
	await visit(other, 'page_maker');
	await press(other, 'Start empty');
	await block(other, 'about').locator('textarea').fill('Back again');
	await press(other, 'Save page');
	await saved(other);
	assert.equal((await pageOf(maker, owner)).blocks[0].text, 'Back again');
	await other.getByRole('button', { name: 'Edit page' }).first().click();
	await press(other, 'Remove page');
	await confirm(other, 'Remove page');
	await other.locator('.pp-start').waitFor();
	assert.equal(await pageOf(maker, owner), null);
	await leave(other);

	assert.deepEqual(errors, []);
	console.log('Profile pages: build, visit, Join, two devices, staff removal and start again all work.');
} finally {
	await browser.close();
	await stop();
}
