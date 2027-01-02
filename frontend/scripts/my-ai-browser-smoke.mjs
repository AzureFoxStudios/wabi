// Settings › My AI from beginning to end, in the real app and with an empty server of its own: a
// member asks for an AI, the owner approves it, the member connects a pretend AI app on the Allow
// page, gives it a room, people call it, the member pauses it and signs the app out. A guest does
// not see the page. Also: what only the owner can end, an older server, a damaged file, the
// keyboard alone, and every language at 1440 and 360 pixels in a light and a dark theme.
// No real AI is called. WABI_SMOKE_SCREENSHOTS names a folder for pictures.
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { AiAppClient } from './ai-app-client.mjs';
import { startApp } from './signed-in-page.mjs';
import { openAdmin, openSettings } from './smoke-shell.mjs';

const app = await startApp(chromium);
const { api, server } = app;
const WIDE = { width: 1440, height: 900 }, NARROW = { width: 360, height: 780 };
const ok = (what) => console.log(`ok  ${what}`);
async function done(answer, what) {
	const { status, body } = await answer;
	assert.ok(status < 300, `${what}: ${status} ${JSON.stringify(body)}`);
	return body;
}
/** At both widths, in every language and in a light and a dark theme: nothing sticks out, no text key shows. */
async function everywhere(page, name) {
	const theme = (id) => page.evaluate(async (id) => (await import('/src/lib/theme/themeStore.ts')).themeStore.setThemeId(id), id);
	const before = await page.evaluate(async () => { let id; (await import('/src/lib/theme/themeStore.ts')).themeStore.subscribe((value) => { id = value.themeId; })(); return id; });
	for (const size of [NARROW, WIDE]) {
		await page.setViewportSize(size);
		await page.waitForTimeout(300);
		// The phone's list of pages covers the page after the width has changed.
		const tab = page.locator('#settings-tab-my_ai');
		if (!(await page.locator('.my-ai').isVisible())) await tab.click();
		for (const language of await app.languages(page)) {
			await app.setLanguage(page, language);
			await page.waitForTimeout(150);
			const seen = await page.locator('.my-ai').evaluate((node) => ({
				out: [...node.querySelectorAll('*')].filter((child) => child.getClientRects().length && !child.closest('.sr-only') && child.getBoundingClientRect().right > Math.min(innerWidth, node.getBoundingClientRect().right) + 1).map((child) => child.outerHTML.slice(0, 120)),
				small: innerWidth > 400 ? [] : [...node.querySelectorAll('button, summary, .rooms label')].filter((child) => child.getClientRects().length && !child.matches('.w-switch, .w-btn--sm, .w-btn--quiet') && child.getBoundingClientRect().height < 32).map((child) => child.outerHTML.slice(0, 120)),
				text: node.innerText
			}));
			assert.deepEqual([seen.out, seen.small], [[], []], `${name} at ${size.width}px in ${language}`);
			assert.doesNotMatch(seen.text, /\b(my_ai|pai|common)\.[a-z_]+|\{\w+\}/i, `${name} in ${language}`);
			if (size === NARROW || language === 'en') await tall(page, `${name}-${size.width}-${language}`);
		}
		await app.setLanguage(page, 'en');
		for (const id of ['light', 'dark']) { await theme(id); await page.waitForTimeout(200); await tall(page, `${name}-${size.width}-${id}`); }
		await theme(before);
	}
}
/** A picture of the whole page, not only the part in view. */
async function tall(page, name) {
	if (!process.env.WABI_SMOKE_SCREENSHOTS) return;
	const size = page.viewportSize();
	const height = await page.locator('.settings-content').evaluate((node) => node.scrollHeight);
	await page.setViewportSize({ width: size.width, height: Math.min(4000, Math.max(size.height, height + 260)) });
	await page.waitForTimeout(100);
	await app.picture(page, name);
	await page.setViewportSize(size);
}

try {
	const owner = await api.register('garden_owner'), hana = await api.register('hana_fixture'), milo = await api.register('milo_fixture');
	await done(api('/admin/policies/auth_policy', { token: owner.token, body: { mode: 'open', allowGuest: true, allowRegister: true, emailVerifyRequired: false } }), 'guests may come');
	const visitor = await done(api('/auth/guest', { body: { username: 'visitor_fixture' } }), 'guest');
	const guest = { id: visitor.user.id, name: visitor.user.username, token: visitor.accessToken, refresh: visitor.refreshToken ?? '', origin: server.origin };
	const room = async (name, people) => {
		const { id } = await done(api('/channels', { token: owner.token, body: { name, channel_type: 'text' } }), name);
		for (const person of people) await done(api(`/channels/${id}/join`, { token: person.token, body: {} }), `join ${name}`);
		return id;
	};
	const beans = await room('beans', [hana, milo, guest]), hearth = await room('hearth', [hana]);
	await room('attic', [milo]);
	await room('shed', [hana]);
	await done(api(`/server-center/ai-spaces/${hearth}`, { token: owner.token, method: 'PUT', body: { mode: 'human' } }), 'a human space');
	for (const person of [owner, hana, milo]) await done(api('/server-center/reception/complete', { token: person.token, body: {} }), 'welcomed');
	const errors = [];
	const open = async (person, viewport = WIDE, options) => {
		const page = await app.tab(await app.device({ viewport, permissions: ['clipboard-read', 'clipboard-write'] }), person, options);
		page.on('pageerror', (error) => errors.push(error.message));
		return page;
	};

	// ── Who sees the page ───────────────────────────────────────────────────
	const guestPage = await open(guest, WIDE, { guest: true });
	const guestSettings = await openSettings(guestPage, 'Appearance');
	assert.equal(await guestSettings.getByRole('tab', { name: 'My AI' }).count(), 0);
	await guestPage.getByRole('combobox', { name: 'Search settings' }).fill('claude');
	assert.equal(await guestPage.getByRole('option').filter({ hasText: 'My AI' }).count(), 0, 'nor does the search name it');
	for (const [path, body] of [['mine'], ['rooms?botUserId=1'], ['request', { username: 'guest_ai' }]]) assert.equal((await api(`/bot/member-ai/${path}`, { token: guest.token, method: body ? 'POST' : 'GET', body })).status, 403);
	// Closed, the tab would end the guest's visit.
	ok('a guest has no such page, and the server refuses a guest who asks it directly');

	// ── Asking, with the keyboard alone ─────────────────────────────────────
	const page = await open(hana);
	const settings = await openSettings(page, 'My AI', { timeout: 90_000 });
	const mine = page.locator('.my-ai');
	await mine.getByRole('heading', { name: 'Connect my AI' }).waitFor({ timeout: 60_000 });
	for (const text of ['You pay for it.', 'The server and its owner can read what your AI reads and writes here', 'It carries your name.', 'never in a human space']) assert.ok((await mine.innerText()).includes(text), text);
	await everywhere(page, '1-empty');
	assert.equal(await mine.getByLabel('Its name').inputValue(), 'hana_fixture-claude', 'a name that says whose it is');
	await mine.getByRole('button', { name: 'ChatGPT' }).click();
	assert.equal(await mine.getByLabel('Its name').inputValue(), 'hana_fixture-chatgpt');
	assert.equal(await mine.getByRole('button', { name: 'Connect my computer' }).count(), 0, 'only with an approved AI');
	await mine.getByLabel('Its name').focus();
	await page.keyboard.press('ControlOrMeta+a');
	await page.keyboard.type('garden_owner');
	await page.keyboard.press('Tab');
	await page.keyboard.type('It keeps my seed list tidy.');
	await page.keyboard.press('Tab');
	await page.keyboard.press('Enter');
	await mine.getByRole('alert').filter({ hasText: 'Nothing was changed. The server says:' }).waitFor();
	assert.equal(await mine.getByLabel('What it is for').inputValue(), 'It keeps my seed list tidy.', 'what was typed stays');
	await mine.getByLabel('Its name').fill('wren_fixture');
	await page.keyboard.press('Enter');
	await mine.getByText('Your request for wren_fixture was sent.').waitFor();
	await mine.getByRole('heading', { name: 'Waiting for the owner' }).waitFor();
	assert.equal(await mine.locator('.news').first().evaluate((node) => node === document.activeElement), true, 'the focus is on what came of it');
	assert.equal(await mine.getByRole('button', { name: 'Send the request' }).count(), 0, 'one request at a time');
	await everywhere(page, '2-waiting');
	ok('a member asks with the keyboard; a name that is taken is said and nothing typed is lost');
	await mine.getByRole('button', { name: 'Take the request back' }).focus();
	await page.keyboard.press('Enter');
	await mine.getByText('Your request for wren_fixture is taken back.').waitFor();
	assert.equal(await mine.locator('.news').first().evaluate((node) => node === document.activeElement), true, 'the focus is on what came of it');
	await mine.getByLabel('Its name').fill('wren_fixture');
	await mine.getByLabel('What it is for').fill('It keeps my seed list tidy.');
	await mine.getByRole('button', { name: 'Send the request' }).click();
	await mine.getByRole('heading', { name: 'Waiting for the owner' }).waitFor();
	ok('an open request is taken back, and the member can ask again at once');

	// ── The owner says no once, then yes ────────────────────────────────────
	const ownerPage = await open(owner);
	const pages = await openAdmin(ownerPage);
	await pages.filter({ hasText: /^\s*AI\b/ }).first().click();
	const panel = ownerPage.locator('.member-ais'), question = ownerPage.getByRole('alertdialog');
	await panel.getByText('It keeps my seed list tidy.').waitFor({ timeout: 60_000 });
	assert.doesNotMatch(await panel.innerText(), /no page where members ask/);
	await panel.getByLabel('Reason if you deny it').fill('Not this month. Ask again in May, please.');
	await app.picture(ownerPage, '2-owner-reason');
	await panel.getByRole('button', { name: 'Deny wren_fixture' }).click();
	await question.getByRole('button', { name: 'Deny', exact: true }).click();
	await panel.getByText('wren_fixture is denied.').waitFor();
	const check = () => mine.getByRole('button', { name: 'Check again' }).click();
	await check();
	await mine.getByRole('heading', { name: 'The owner said no' }).waitFor();
	assert.ok((await mine.innerText()).includes('Not this month. Ask again in May, please.'), 'the reason reaches the member');
	await everywhere(page, '3-refused');
	await mine.getByLabel('Its name').fill('wren_fixture');
	await mine.getByRole('button', { name: 'Send the request' }).click();
	await mine.getByRole('heading', { name: 'Waiting for the owner' }).waitFor();
	// It is on the owner's page by itself.
	await panel.getByRole('button', { name: 'Approve wren_fixture' }).click();
	await question.locator('input[type="password"]').fill(app.password);
	await ownerPage.keyboard.press('Enter');
	await panel.getByText('wren_fixture is approved.').waitFor();
	await check();
	const card = mine.locator('.ai').first();
	await card.getByText('Not paused').waitFor();
	await card.getByText('No AI app is connected yet').waitFor();
	ok('a refusal is shown and the member can ask again; then the owner approves on their own page');

	// ── A pretend AI app ────────────────────────────────────────────────────
	await card.getByRole('button', { name: 'Codex' }).click();
	await card.getByRole('button', { name: 'Show the address' }).click();
	const address = card.getByLabel('Address for Codex');
	await address.waitFor();
	const line = await address.inputValue();
	assert.match(line, /^codex mcp add \S+ --url http:\/\/127\.0\.0\.1:\d+\/mcp\/\S+$/);
	await card.getByText('Codex: the address is made, but no app has signed in with it yet').waitFor();
	await card.getByRole('button', { name: 'Copy', exact: true }).click();
	await card.getByText('Copied.').waitFor();
	assert.equal(await page.evaluate(() => navigator.clipboard.readText()), line);
	const client = new AiAppClient(line.split(' ').at(-1));
	const start = await client.start();
	// The Allow page belongs to the server's own address. This server has no built app in it, so
	// the browser gets the page's files from the one that is being worked on.
	const context = page.context();
	await context.route(`${server.origin}/**`, async (route) => {
		const { pathname, search } = new URL(route.request().url());
		if (/^\/(api|mcp|socket\.io|\.well-known|uploads)\b/.test(pathname)) return route.continue();
		return route.fulfill({ response: await route.fetch({ url: app.address + pathname + search }) });
	});
	const allow = await context.newPage();
	allow.on('pageerror', (error) => errors.push(error.message));
	await allow.route(`${client.back}*`, (route) => route.fulfill({ body: 'back' }));
	await allow.goto(start, { timeout: 90_000 });
	await allow.locator('#ai-name').fill('hana_fixture');
	await allow.locator('#ai-password').fill(app.password);
	await allow.getByRole('button', { name: 'Sign in' }).click();
	await allow.getByRole('heading', { name: 'Connect Codex to your AI @wren_fixture?' }).waitFor();
	await allow.getByLabel('Your Wabi password').fill(app.password);
	await allow.getByRole('button', { name: 'Allow', exact: true }).click();
	await allow.waitForURL(/45997\/callback\?code=/);
	await client.finish(allow.url());
	await allow.close();
	await page.bringToFront();
	await page.evaluate(() => window.dispatchEvent(new Event('focus')));
	await card.getByText(/^Codex: connected since /).waitFor();
	assert.deepEqual((await client.tool('list_rooms')).items, []);
	ok('the page gives an address, the app signs in on the Allow page, and the page says it is connected');

	// ── Its rooms ───────────────────────────────────────────────────────────
	const box = card.getByRole('checkbox', { name: '#beans' });
	assert.equal(await box.isChecked(), false);
	await box.focus();
	await page.keyboard.press('Space');
	await card.getByText('wren_fixture is now in #beans.').waitFor();
	assert.equal(await box.evaluate((node) => node === document.activeElement), true, 'the keyboard keeps its place');
	assert.deepEqual((await client.tool('list_rooms')).items.map((item) => item.name), ['beans']);
	assert.equal(await card.getByRole('checkbox', { name: /hearth|attic/ }).count(), 0);
	await card.getByText(/^Not available \(\d+\)$/).click();
	const closed = await card.locator('.closed').innerText();
	assert.match(closed, /#hearth\s+It is a human space\. No AI may enter\./);
	assert.match(closed, /#attic\s+You are not in this room\./);
	await everywhere(page, '4-connected');
	ok('it goes into a room its member is in; a human space and a room they are not in say why not');

	// ── Who may call it ─────────────────────────────────────────────────────
	const says = async (person, content) => (await done(api('/messages', { token: person.token, body: { channel_id: beans, content } }), content)).id;
	const answers = async (to, text) => client.tool('reply_in_chat', { roomId: beans, messageId: to, text });
	const own = await answers(await says(hana, '@wren_fixture which beans?'), 'The brown ones.');
	assert.ok(!own.refused, own.refused);
	const refused = await answers(await says(milo, '@wren_fixture and the peas?'), 'The green ones.');
	assert.match(refused.refused, /Only this AI's keeper/);
	const people = card.getByRole('switch', { name: 'Other people in its rooms' });
	assert.deepEqual([await card.getByRole('switch', { name: 'My other AIs' }).getAttribute('aria-checked'), await people.getAttribute('aria-checked'), await card.getByRole('switch', { name: 'Other members’ AIs' }).getAttribute('aria-checked')], ['true', 'false', 'false']);
	await card.getByText('Guests can never call it.').waitFor();
	await people.focus();
	await page.keyboard.press('Space');
	await card.getByText('Saved.').waitFor();
	assert.equal(await people.evaluate((node) => node === document.activeElement), true);
	const now = await answers(await says(milo, '@wren_fixture and the peas?'), 'The green ones.');
	assert.ok(!now.refused, now.refused);
	const byGuest = await answers(await says(guest, '@wren_fixture and me?'), 'Hello.');
	assert.match(byGuest.refused, /guest/i);
	ok('it answers its member; other people after the switch; a guest never');

	// ── The owner closes something ──────────────────────────────────────────
	const { requests } = await done(api('/bot/member-ai/mine', { token: hana.token, method: 'GET' }), 'mine');
	const bot = requests.at(-1).botUserId;
	await done(api('/bot/member-ai/wake', { token: owner.token, body: { botUserId: bot, myOtherAis: true, people: false, otherMembersAis: false } }), 'the owner closes');
	for (const [key, value] of [['member_ai_placement', { membersMayPlace: false }], ['bot_wake', { ownerBotsWakeEachOther: false }]]) await done(api(`/admin/policies/${key}`, { token: owner.token, body: value }), key);
	await check();
	await card.getByText('The server owner changed this last').waitFor();
	await card.getByText('The server owner has turned off that AIs answer each other.').waitFor();
	await card.getByText('The server owner has turned off that members let their AIs into rooms.').waitFor();
	assert.equal(await people.getAttribute('aria-checked'), 'false');
	assert.equal(await box.isDisabled(), false, 'taking it out still works');
	assert.equal(await card.getByRole('checkbox', { name: '#shed' }).isDisabled(), true);
	ok('what the owner closed is said, and only what the server accepts is offered');

	// ── Steps opened by hand, and back from another window ──────────────────
	const steps = card.locator('summary', { hasText: 'How to connect' });
	const inSteps = card.locator('.address input');
	assert.equal(await inSteps.isVisible(), false, 'the app is connected: the steps are folded');
	await steps.click();
	await inSteps.waitFor();
	const readAgain = page.waitForResponse((response) => response.url().includes('/member-ai/connections?'));
	await page.evaluate(() => window.dispatchEvent(new Event('focus')));
	await (await readAgain).finished();
	await page.evaluate(() => new Promise((drawn) => requestAnimationFrame(() => requestAnimationFrame(drawn))));
	assert.equal(await inSteps.isVisible(), true, 'the steps stay open');
	await steps.click();
	ok('steps somebody opened stay open when they come back from the app');

	// ── What it did ─────────────────────────────────────────────────────────
	await card.getByRole('button', { name: 'Show what it did' }).click();
	const log = card.getByRole('list', { name: 'What it did' });
	await log.getByText('Wrote a message · #beans').first().waitFor();
	const told = await log.innerText();
	for (const text of ['Was not allowed to write a message', 'Was let into a room · #beans · by you', 'Who may call it was changed · by the server owner or staff', 'An AI app signed in']) assert.ok(told.includes(text), `${text}\n${told}`);
	assert.doesNotMatch(told, /brown|peas/, 'no text of a message');
	await everywhere(page, '5-closed-by-owner');
	ok('its log says what it did and who changed what, without any message');

	// ── Pause ───────────────────────────────────────────────────────────────
	await card.getByRole('button', { name: 'Pause wren_fixture' }).click();
	await card.getByText('wren_fixture is paused.').waitFor();
	assert.match(JSON.stringify(await client.rpc('tools/call', { name: 'list_rooms', arguments: {} })), /pause/i);
	const dialog = page.getByRole('alertdialog');
	await card.getByRole('button', { name: 'Let wren_fixture continue' }).click();
	await dialog.locator('input[type="password"]').fill('not it');
	await page.keyboard.press('Enter');
	await dialog.getByText('That password is not right.').waitFor();
	await app.picture(page, '6-continue');
	await done(api('/bot/member-ai/pause', { token: owner.token, body: { botUserId: bot, paused: true } }), 'the owner pauses too');
	await dialog.locator('input[type="password"]').fill(app.password);
	await page.keyboard.press('Enter');
	await card.getByText('Paused by the server owner. Only the owner can lift this.').waitFor();
	assert.equal(await card.getByRole('button', { name: /continue/i }).count(), 0, 'nothing offers to lift the owner’s pause');
	assert.match(JSON.stringify(await client.rpc('tools/call', { name: 'list_rooms', arguments: {} })), /pause/i);
	await done(api('/bot/member-ai/pause', { token: owner.token, headers: { 'X-Stepup-Token': await api.stepup(owner.token) }, body: { botUserId: bot, paused: false } }), 'the owner lifts it');
	assert.equal((await client.tool('list_rooms')).items.length, 1, 'after the pause the app is still signed in');
	ok('the member pauses it and lets it continue with their password; the owner’s pause stays until the owner lifts it');

	// ── Signing the app out ─────────────────────────────────────────────────
	await check();
	await card.getByRole('button', { name: 'Sign Codex out' }).click();
	await dialog.getByRole('button', { name: 'Sign out', exact: true }).click();
	await card.getByText('Codex is signed out.').waitFor();
	assert.ok((await client.rpc('tools/list')).status >= 400, 'its sign-in is over');
	await card.getByText('No AI app is connected yet').waitFor();
	ok('the member signs the app out, and it can do nothing any more');

	// ── A small model on a computer at home ─────────────────────────────────
	await card.getByRole('button', { name: 'Another app', exact: true }).click();
	await card.getByRole('button', { name: 'Show the address' }).click();
	const anyApp = card.getByLabel('Address for Another app');
	await anyApp.waitFor();
	const usual = await anyApp.inputValue();
	const small = card.getByRole('checkbox', { name: 'For a small model that runs on a computer at home' });
	await small.check();
	assert.equal(await anyApp.inputValue(), `${usual}?short`);
	await everywhere(page, '7-small-model');
	const home = new AiAppClient(await anyApp.inputValue());
	const back = await done(api(`/ai-connections/${usual.split('/').pop()}/allow`, { token: hana.token, headers: { 'X-Stepup-Token': await api.stepup(hana.token) }, body: Object.fromEntries(new URL(await home.start()).searchParams) }), 'the small model signs in');
	await home.finish(back.returnUrl);
	assert.deepEqual((await home.rpc('tools/list')).result.tools.map((tool) => tool.name), ['look_up', 'cards', 'decisions', 'wiki', 'chat', 'new_card', 'set_status', 'say']);
	const read = (await home.rpc('tools/call', { name: 'chat', arguments: { room: 'beans' } })).result;
	assert.ok(!read.isError && /: @wren_fixture /.test(read.content[0].text), JSON.stringify(read));
	assert.equal((await home.rpc('tools/call', { name: 'chat', arguments: { room: 'attic' } })).result.content[0].text, 'There is no chat room called "attic". There are: "beans".');
	await small.uncheck();
	assert.equal(await anyApp.inputValue(), usual);

	// The list as it reads after the server got another address. (A member connects six times a minute at
	// most, and this check needs them all; that the old address ends is in member_ai_sign_in_contract.rs.)
	const list = '**/api/bot/member-ai/connections?*';
	await page.route(list, async (route) => {
		const response = await route.fetch();
		await route.fulfill({ response, body: (await response.text()).replaceAll(server.origin, 'https://old.example') });
	});
	await check();
	await card.getByText(/^Another app: connected since .+ · at old\.example$/).waitFor();
	await card.getByText(`This address was made at old.example, and you are at ${new URL(server.origin).host}.`).waitFor();
	assert.equal(await anyApp.isVisible(), false, 'the old address is not the one to copy now');
	await everywhere(page, '7-old-address');
	await page.unroute(list);
	await card.getByRole('button', { name: 'Make a new address here' }).click();
	await card.getByText('old.example').first().waitFor({ state: 'detached' });
	assert.equal(await anyApp.inputValue(), usual);
	ok('an address from before the server moved is said, and the new one is one button away');
	await check();
	await card.getByRole('button', { name: /^Sign .+ out$/ }).click();
	await dialog.getByRole('button', { name: 'Sign out', exact: true }).click();
	await card.getByText('No AI app is connected yet').waitFor();
	assert.ok((await home.rpc('tools/list')).status >= 400, 'its sign-in is over as well');
	ok('a small model gets an address of its own kind: eight tools, and rooms by their names');

	// ── Their own computer, without asking again ────────────────────────────
	await mine.getByRole('button', { name: 'Connect my computer' }).click();
	const computer = mine.locator('.ai').nth(1);
	await computer.getByText('hana_fixture-computer', { exact: true }).waitFor();
	const command = await computer.locator('.address input').inputValue();
	assert.match(command, /^node -e "[^"$`]+" http:\/\/127\.0\.0\.1:\d+\/mcp\/\S+$/);
	assert.equal(await computer.getByRole('switch').count(), 0, 'nobody calls a computer');
	await mine.getByText('Nothing reported yet.').waitFor();
	const program = new AiAppClient(command.split(' ').at(-1));
	const { returnUrl } = await done(api(`/ai-connections/${program.url.split('/').pop()}/allow`, { token: hana.token, headers: { 'X-Stepup-Token': await api.stepup(hana.token) }, body: Object.fromEntries(new URL(await program.start()).searchParams) }), 'the program signs in');
	await program.finish(returnUrl);
	await program.tool('sync_computer', { report: { computerId: 'c', projects: [], sessions: [], updates: [], limits: [{ provider: 'claudeAgent', checkedAtMillis: Date.now(), windows: [{ id: 'seven_day', windowMinutes: 10080, usedPercent: 38, resetsAtMillis: Date.now() + 3e8 }] }] } });
	await check();
	await computer.getByText(/^Program on my computer: connected since /).waitFor();
	await mine.getByText('62% left').waitFor({ timeout: 40_000 });
	await everywhere(page, '6-computer');
	// The owner's table has it at once, as a computer and not as one more AI.
	const table = ownerPage.locator('.ai-table');
	await table.getByText('hana_fixture’s computer', { exact: true }).waitFor();
	await table.locator('li', { hasText: 'hana_fixture’s own AI' }).getByText('Nobody is signed in').waitFor();
	await table.getByRole('button', { name: 'Settings of hana_fixture-computer' }).click();
	await table.getByText(/^This is a computer, not an AI\./).waitFor();
	assert.equal(await table.getByText('People call it with').count(), 0, 'nobody calls a computer');
	await app.picture(ownerPage, '6-owner-computer');
	ok('the member connects their computer without a second approval, and sees what is left of their AI');

	// ── Nothing of it stays in the browser ──────────────────────────────────
	const kept = await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }, location.href]));
	assert.ok(!kept.includes(client.url) && !kept.includes(app.password) && !kept.includes(client.tokens.access_token));

	// ── An older server, a damaged file, no answer ──────────────────────────
	const answersWith = async (reply, text) => {
		await page.route('**/api/bot/member-ai/mine', reply);
		await check();
		await mine.getByText(text).waitFor();
		assert.equal(await mine.locator('.ai').count() + await mine.getByRole('button', { name: 'Send the request' }).count(), 0, 'nothing is claimed about the AI');
		await page.unroute('**/api/bot/member-ai/mine');
	};
	await answersWith((route) => route.abort(), 'Your AIs could not be loaded');
	await server.restart((data) => writeFile(join(data, 'bot_requests.json'), '{'));
	await check();
	await mine.getByText('The server cannot read its list of members’ AIs right now.').waitFor({ timeout: 30_000 });
	await app.picture(page, '7-damaged');
	await page.route('**/api/bot/member-ai/mine', (route) => route.fulfill({ status: 404, body: '' }));
	await check();
	await mine.getByText('This server is older than the app').waitFor();
	await app.picture(page, '7-old');
	await settings.getByRole('tab', { name: 'Emojis' }).waitFor({ state: 'attached' });
	ok('an older server, a damaged file and no answer each have their own words');
	assert.deepEqual(errors, []);
	console.log('my-ai: ok');
} catch (error) {
	await app.failed();
	throw error;
} finally {
	await app.stop();
}
