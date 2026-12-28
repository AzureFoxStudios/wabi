// A member's own AI from the question to the end, in the real app: a member asks, the owner approves
// with their password, a message of the AI shows whose it is (and to a guest only that it is
// somebody's), the composer and the header say what the room is, a moderator takes it out of the
// room, the owner pauses and retires it. And what the screens say when the file is damaged or the
// server is an older one.
// Nobody gets a key for a member's AI yet, so its one message is put in place with a key written
// into the stopped server's own file.
// WABI_SMOKE_SCREENSHOTS names a folder for pictures, at 1440 and 390 pixels wide.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { startApp } from './signed-in-page.mjs';
import { openAdmin } from './smoke-shell.mjs';

const app = await startApp(chromium);
const { api, server } = app;
const WIDE = { width: 1440, height: 900 }, PHONE = { width: 390, height: 844 };
const passed = [];
const ok = (what) => { passed.push(what); console.log(`ok  ${what}`); };
async function done(answer, what) {
	const { status, body } = await answer;
	assert.ok(status < 300, `${what}: ${status} ${JSON.stringify(body)}`);
	return body;
}
/** The room, the way a person opens it from the list. */
const show = (page) => page.getByRole('button', { name: /beans/ }).first().click();
/** At both widths and in every language: nothing sticks out of its box or the screen, no text key shows. */
async function everywhere(page, part, name) {
	for (const size of [WIDE, PHONE]) {
		await page.setViewportSize(size);
		for (const language of await app.languages(page)) {
			await app.setLanguage(page, language);
			await part.scrollIntoViewIfNeeded();
			await page.waitForTimeout(150);
			const seen = await part.evaluate((node) => ({
				out: [...node.querySelectorAll('*')].filter((child) => child.getClientRects().length && !child.closest('.sr-only') && (child.getBoundingClientRect().right > innerWidth + 1 || child.getBoundingClientRect().right > node.getBoundingClientRect().right + 1)).map((child) => child.outerHTML.slice(0, 120)),
				text: node.innerText
			}));
			assert.deepEqual(seen.out, [], `${name} at ${size.width}px in ${language}`);
			assert.doesNotMatch(seen.text, /\b(member_ai|room_ai|ai_space|ai_list|bot_rooms)\.[a-z_]+|\{\w+\}/, `${name} in ${language}`);
			await app.picture(page, `${name}-${size.width}-${language}`);
		}
	}
	await app.setLanguage(page, 'en');
	await page.setViewportSize(WIDE);
}

/** Nothing in the open question sticks out of it, also not its buttons, at both widths. */
async function questionFits(page, question, name) {
	for (const size of [PHONE, WIDE]) {
		await page.setViewportSize(size);
		await page.waitForTimeout(150);
		const out = await question.evaluate((node) => {
			const frame = node.getBoundingClientRect();
			return [frame.right > innerWidth + 1 && 'the question itself', ...[...node.querySelectorAll('*')].filter((child) => child.getBoundingClientRect().right > frame.right + 1 || child.scrollWidth > child.clientWidth + 1 && getComputedStyle(child).display !== 'inline' && child.tagName !== 'INPUT').map((child) => child.outerHTML.slice(0, 100))].filter(Boolean);
		});
		assert.deepEqual(out, [], `${name} at ${size.width}px`);
		await app.picture(page, `${name}-${size.width}`);
	}
}

try {
	// ── People, a room and two questions ────────────────────────────────────
	const owner = await api.register('garden_owner'), moderator = await api.register('garden_helper');
	const hana = await api.register('hana_fixture'), milo = await api.register('milo_fixture');
	await done(api('/admin/policies/auth_policy', { token: owner.token, body: { mode: 'open', allowGuest: true, allowRegister: true, emailVerifyRequired: false } }), 'guests may come');
	const room = (await done(api('/channels', { token: owner.token, body: { name: 'beans', channel_type: 'text' } }), 'room')).id;
	const visitor = (await done(api('/auth/guest', { body: { username: 'visitor_fixture' } }), 'guest'));
	const guest = { id: visitor.user.id, name: visitor.user.username, token: visitor.accessToken, refresh: visitor.refreshToken ?? '', origin: server.origin };
	for (const person of [moderator, hana, milo, guest]) await done(api(`/channels/${room}/join`, { token: person.token, body: {} }), 'join');
	for (const person of [owner, moderator, hana, milo]) await done(api('/server-center/reception/complete', { token: person.token, body: {} }), 'welcomed');
	await done(api('/bot/member-ai/request', { token: hana.token, body: { username: 'wren_fixture', note: 'It keeps my seed list tidy.' } }), 'hana asks');
	// The second letter is Cyrillic.
	await done(api('/bot/member-ai/request', { token: milo.token, body: { username: 'f\u043Ex_fixture', note: '' } }), 'milo asks');

	const LONG = 'WM'.repeat(16);
	await done(api('/bot/member-ai/request', { token: moderator.token, body: { username: LONG, note: 'n'.repeat(280) } }), 'the moderator asks');

	const ownerPage = await app.tab(await app.device({ viewport: WIDE }), owner);
	const errors = [];
	ownerPage.on('pageerror', (error) => errors.push(error.message));
	const role = (who, roleName) => ownerPage.evaluate(async ({ id, roleName }) => {
		const { socket } = await import('/src/lib/socket.ts');
		let current; socket.subscribe((value) => { current = value; })();
		await new Promise((resolve, reject) => {
			current.once('assign-role-success', resolve);
			current.once('assign-role-error', (answer) => reject(new Error(answer.error)));
			current.emit('assign-role', { targetUserId: id, roleName, requestId: `smoke-${Math.random()}` });
		});
	}, { id: who.id, roleName });
	await role(moderator, 'mod');

	// ── The owner answers, with the keyboard ────────────────────────────────
	const pages = await openAdmin(ownerPage);
	await pages.filter({ hasText: /^\s*AI\b/ }).first().click();
	const panel = ownerPage.locator('.member-ais');
	await panel.getByText('It keeps my seed list tidy.').waitFor({ timeout: 60_000 });
	assert.match(await panel.innerText(), /mixes letters of different alphabets[\s\S]*о U\+043E/);
	await everywhere(ownerPage, panel, '1-requests');
	ok('the owner sees who asks, and a name that looks like another one is pointed out');

	const dialog = ownerPage.getByRole('alertdialog');
	const press = async (name, where = panel) => { await where.getByRole('button', { name, exact: true }).focus(); await ownerPage.keyboard.press('Enter'); await dialog.waitFor(); };
	await press('Approve wren_fixture');
	assert.match(await dialog.innerText(), /Approve wren_fixture for hana_fixture\?/);
	await ownerPage.keyboard.type('not the password');
	await ownerPage.keyboard.press('Enter');
	await dialog.getByText('That password is not correct.').waitFor();
	assert.equal((await done(api('/bot/member-ai/requests', { token: owner.token, method: 'GET' }), 'list')).requests[0].status, 'open');
	await app.picture(ownerPage, '2-approve-1440');
	await ownerPage.setViewportSize(PHONE);
	await app.picture(ownerPage, '2-approve-390');
	await ownerPage.setViewportSize(WIDE);
	await ownerPage.keyboard.type(app.password);
	await ownerPage.keyboard.press('Enter');
	await panel.getByText('wren_fixture is approved.').waitFor();
	assert.equal(await panel.locator('.news').evaluate((node) => node === document.activeElement), true, 'the focus is on what came of it');
	// The longest name, of the widest letters: what may be made to look like another name is not cut off.
	await press(`Approve ${LONG}`);
	await questionFits(ownerPage, dialog, '2-approve-long');
	await ownerPage.keyboard.type(app.password);
	await ownerPage.keyboard.press('Enter');
	await panel.getByText(`${LONG} is approved.`).waitFor();
	await press('Deny fоx_fixture');
	await ownerPage.keyboard.press('Escape');
	await dialog.waitFor({ state: 'detached' });
	assert.equal(await panel.getByRole('button', { name: 'Deny fоx_fixture', exact: true }).count(), 1);
	await panel.getByRole('button', { name: 'Deny fоx_fixture', exact: true }).click();
	await dialog.getByRole('button', { name: 'Deny', exact: true }).click();
	await panel.getByText('fоx_fixture is denied.').waitFor();
	await panel.getByText('No member is waiting for an answer.').waitFor();
	ok('approving asks for the password, again when it is wrong, and works with the keyboard alone');

	const table = ownerPage.locator('.ai-table');
	const row = (name) => table.locator('li', { has: ownerPage.locator('strong', { hasText: new RegExp(`^${name}$`) }) });
	await row('wren_fixture').getByText('hana_fixture’s own AI').waitFor();
	await row(LONG).waitFor();
	const requests = (await done(api('/bot/member-ai/requests', { token: owner.token, method: 'GET' }), 'list')).requests;
	const bot = requests[0].botUserId, long = requests[2].botUserId;
	await table.getByRole('button', { name: 'Settings of wren_fixture' }).click();
	await table.locator('.settings').getByText('#beans').first().waitFor();
	await table.getByText('It works only in channels hana_fixture is in too.').waitFor();
	await everywhere(ownerPage, table, '3-approved');
	ok('it is in the table of AIs at once, and what it may do where is chosen there');

	// ── The AI says something ───────────────────────────────────────────────
	await done(api('/bot/channel-access', { token: owner.token, headers: { 'X-Stepup-Token': await api.stepup(owner.token) }, body: { botUserId: bot, channelId: room, allow: true } }), 'into the room');
	const key = `wbt_${randomBytes(32).toString('hex')}`;
	await server.restart(async (data) => {
		const file = join(data, 'bots.json'), bots = JSON.parse(await readFile(file, 'utf8'));
		bots.bots[bot].tokenHash = createHash('sha256').update(key).digest('hex');
		await writeFile(file, JSON.stringify(bots));
	});
	const call = await done(api('/messages', { token: hana.token, body: { channel_id: room, content: '@wren_fixture which beans?' } }), 'hana calls it');
	await done(fetch(`${server.origin}/api/bot/send-message`, { method: 'POST', headers: { Authorization: `Bot ${key}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ channel_id: room, content: 'The brown ones.', replyTo: call.id }) }).then(async (answer) => ({ status: answer.status, body: await answer.json() })), 'the AI answers');

	const open = async (person, options) => {
		const page = await app.tab(await app.device({ viewport: WIDE }), person, options);
		page.on('pageerror', (error) => errors.push(error.message));
		await show(page);
		const message = page.locator('.message').filter({ hasText: 'The brown ones.' }).last();
		await message.waitFor({ timeout: 20_000 });
		return { page, message };
	};
	const [member, visitorView, staff] = await Promise.all([open(milo), open(guest, { guest: true }), open(moderator)]);
	await member.message.getByText("hana_fixture's AI").waitFor();
	await visitorView.message.getByText("a member's AI").waitFor();
	assert.doesNotMatch(await visitorView.message.innerText(), /hana/);
	ok('a message says whose AI wrote it; a guest reads only that it is a member’s');

	// ── What the room is ────────────────────────────────────────────────────
	const chip = member.page.locator('.stage-a__ai');
	await chip.focus();
	await member.page.keyboard.press('Enter');
	const list = member.page.locator('.room-ais');
	await list.getByText("hana_fixture's AI").waitFor();
	assert.equal(await member.page.locator('.composer .privacy-badge__aside').count(), 0, 'said once on a wide screen');
	await app.picture(member.page, '4-room-1440-en');
	await member.page.keyboard.press('Escape');
	assert.equal(await chip.evaluate((node) => node === document.activeElement), true);
	await everywhere(member.page, member.message, '5-message');
	await member.page.setViewportSize(PHONE);
	for (const [language, words] of [['es', 'Espacio con IA'], ['th', 'พื้นที่ที่มี AI'], ['en', 'AI space']]) {
		await app.setLanguage(member.page, language);
		await member.page.locator('.composer .privacy-badge__aside').getByText(words).waitFor();
		const box = await member.page.locator('.composer .privacy-badge__aside').boundingBox(), nav = await member.page.locator('.mobile-bottom-nav').boundingBox();
		assert.ok(box.x >= 0 && box.x + box.width <= PHONE.width && box.y + box.height <= nav.y + 1, `the words are on the screen: ${JSON.stringify([box, nav])}`);
		await app.picture(member.page, `6-composer-390-${language}`);
	}
	await member.page.getByRole('button', { name: 'More actions', exact: true }).first().click();
	await member.page.getByRole('menuitem', { name: 'AI space' }).click();
	await list.getByText("hana_fixture's AI").waitFor();
	await app.picture(member.page, '4-room-390-en');
	await member.page.keyboard.press('Escape');
	await member.page.setViewportSize(WIDE);
	ok('the header lists the AIs with their keepers; on a phone the composer says what the room is');

	// ── Staff take it out ───────────────────────────────────────────────────
	const menu = (view) => view.page.getByRole('menuitem', { name: 'Remove this AI from the room' });
	await member.message.click({ button: 'right' });
	await member.page.getByRole('menuitem', { name: 'Copy text' }).waitFor();
	assert.equal(await menu(member).count(), 0, 'a member is not offered what the server refuses');
	await member.page.keyboard.press('Escape');

	const remove = async (reason) => {
		await staff.message.click({ button: 'right' });
		await menu(staff).click();
		const question = staff.page.getByRole('dialog', { name: 'Remove wren_fixture from this room?' });
		await question.waitFor();
		assert.equal(await question.getByRole('button', { name: 'Remove from room' }).isDisabled(), true, 'a reason is needed');
		// Typed without a click: the field has the focus.
		await staff.page.keyboard.type(reason);
		assert.equal(await question.getByLabel('Reason').inputValue(), reason);
		return question;
	};
	await staff.message.click({ button: 'right' });
	await menu(staff).waitFor();
	await app.picture(staff.page, '7-menu-1440');
	await staff.page.keyboard.press('Escape');
	// Its keeper becomes a moderator while the question is open: the server says no, and why.
	let question = await remove('Too many beans');
	await app.picture(staff.page, '8-reason-1440');
	await staff.page.setViewportSize(PHONE);
	await app.picture(staff.page, '8-reason-390');
	await staff.page.setViewportSize(WIDE);
	await role(hana, 'mod');
	await staff.page.keyboard.press('Enter');
	await staff.page.getByText("Only staff above this AI's keeper can act on it").waitFor();
	await question.waitFor({ state: 'detached' });
	await staff.message.click({ button: 'right' });
	await staff.page.getByRole('menuitem', { name: 'Copy text' }).waitFor();
	assert.equal(await menu(staff).count(), 0, 'after the refusal it is not offered any more');
	await staff.page.keyboard.press('Escape');
	await role(hana, 'member');
	await staff.page.reload();
	await staff.page.locator('.main-content .chat-surface').waitFor({ timeout: 60_000 });
	await show(staff.page);
	await staff.message.getByText("hana_fixture's AI").waitFor();
	question = await remove('Too many beans');
	await question.getByRole('button', { name: 'Remove from room' }).click();
	await staff.page.getByText('wren_fixture was removed from this room.').waitFor();
	const left = await done(api(`/channels/${room}/ai-accounts`, { token: moderator.token, method: 'GET' }), 'list');
	assert.deepEqual(left.accounts, []);
	// It is in no list of the room any more, and is still not taken for a person.
	await staff.message.locator('.ai-whose').waitFor({ state: 'detached' });
	assert.equal(await staff.message.locator('.w-role').innerText().then((text) => text.toLowerCase()), 'bot');
	ok('a moderator takes it out with a reason; its message stays, and a refusal is shown in words');

	// ── The owner pauses and retires ────────────────────────────────────────
	await ownerPage.reload();
	await ownerPage.locator('.main-content').waitFor({ timeout: 60_000 });
	if (!(await panel.isVisible())) await (await openAdmin(ownerPage)).filter({ hasText: /^\s*AI\b/ }).first().click();
	await table.getByRole('button', { name: 'Settings of wren_fixture' }).click();
	await table.getByRole('button', { name: 'Pause', exact: true }).click();
	await table.getByText('wren_fixture is paused.').waitFor();
	await row('wren_fixture').getByText('Paused by you', { exact: true }).waitFor();
	await done(api('/bot/member-ai/pause', { token: hana.token, body: { botUserId: bot, paused: true } }), 'its keeper pauses too');
	await done(api('/bot/disable', { token: owner.token, body: { botUserId: long } }), 'switched off elsewhere');
	await ownerPage.evaluate(() => window.dispatchEvent(new Event('focus')));
	await row('wren_fixture').getByText('Paused by you and by its member').waitFor();
	// Off, but not retired: it stays, or nobody could finish that.
	await row(LONG).getByText('Switched off. Press − to finish.').waitFor();
	assert.equal(await table.getByRole('button', { name: `Settings of ${LONG}` }).count(), 0, 'there is nothing left to set');
	await app.picture(ownerPage, '9-switched-off-1440');
	await panel.getByRole('button', { name: 'Check again' }).focus();
	await ownerPage.keyboard.press('Enter');
	await panel.getByText('The list is up to date.').waitFor();
	assert.equal(await panel.getByRole('button', { name: 'Check again' }).evaluate((node) => node === document.activeElement), true, 'the button keeps the focus');
	await press('Resume…', table);
	assert.match(await dialog.innerText(), /stays paused until they resume it/);
	await ownerPage.keyboard.type(app.password);
	await ownerPage.keyboard.press('Enter');
	await row('wren_fixture').getByText('Paused by its member').waitFor();
	await press('Retire wren_fixture', table);
	assert.match(await dialog.innerText(), /This cannot be undone/);
	assert.equal(await dialog.getByRole('button', { name: 'Cancel' }).evaluate((node) => node === document.activeElement), true);
	await app.picture(ownerPage, '9-retire-1440');
	await ownerPage.setViewportSize(PHONE);
	await app.picture(ownerPage, '9-retire-390');
	await ownerPage.setViewportSize(WIDE);
	await dialog.getByRole('button', { name: 'Retire for good' }).click();
	await table.getByText('wren_fixture is retired and out of every community channel.').waitFor();
	assert.equal(await row('wren_fixture').count(), 0);
	await panel.getByRole('button', { name: 'Check again' }).click();
	await panel.getByText('Denied and retired (2)').click();
	await everywhere(ownerPage, panel, '10-over');
	ok('the owner’s pause and the keeper’s are kept apart, and retiring says first that it is for good');

	// ── What cannot be read, and an older server ────────────────────────────
	const file = join(server.data, 'bot_requests.json'), good = await readFile(file, 'utf8');
	await writeFile(file, 'not json');
	await panel.getByRole('button', { name: 'Check again' }).click();
	await panel.getByText('cannot read its file').waitFor();
	assert.equal(await panel.getByText('No member is waiting').count(), 0);
	await everywhere(ownerPage, panel, '11-unreadable');
	// What the server still lets the owner do is still there.
	await panel.getByRole('button', { name: `Pause ${LONG}` }).click();
	await panel.getByText('the pause could not be saved').waitFor();
	await writeFile(file, good);
	await panel.getByRole('button', { name: 'Check again' }).click();
	await panel.getByText('No member is waiting for an answer.').waitFor();
	// Repaired, and back in this window: the one that is off can be finished now.
	await ownerPage.evaluate(() => window.dispatchEvent(new Event('focus')));
	await press(`Retire ${LONG}`, table);
	await dialog.getByRole('button', { name: 'Retire for good' }).click();
	await row(LONG).waitFor({ state: 'detached' });
	const missing = (route) => route.fulfill({ status: 404, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' }, body: '{"error":"not_found"}' });
	await ownerPage.route('**/api/bot/member-ai/requests', missing);
	await panel.getByRole('button', { name: 'Check again' }).click();
	await panel.getByText('older than the app').waitFor();
	await member.page.route('**/ai-accounts', missing);
	await member.page.reload();
	await member.page.locator('.main-content .chat-surface').waitFor({ timeout: 60_000 });
	await show(member.page);
	await member.message.locator('.w-role').getByText('Bot', { exact: true }).waitFor();
	assert.equal(await member.message.locator('.ai-whose').count(), 0);
	ok('a damaged file is said in words, and with an older server a message says plain "Bot"');

	assert.deepEqual(errors, []);
	console.log(`${passed.length} parts passed`);
} catch (error) {
	await app.failed();
	throw error;
} finally {
	await app.stop();
}
