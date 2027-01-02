// Meetings in a room, with two people on a real, empty server: one asks on a computer, the other answers on a
// phone, also without a signal; then it is moved, one begins, both hop into the voice room, and one is cancelled. WABI_SMOKE_SCREENSHOTS
// names a folder for pictures.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { chromium } from 'playwright';
import { startApp } from './signed-in-page.mjs';

const app = await startApp(chromium, {}, ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream']);
const { api } = app;
const MINUTE = 60_000;
const phone = { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true };
const ok = (what) => console.log(`ok  ${what}`);

try {
	const mina = await api.register('Mina');
	assert.equal((await api('/admin/policies/auth_policy', { token: mina.token, body: { mode: 'open', allowGuest: true, allowRegister: true, emailVerifyRequired: false } })).status, 200);
	const theo = await api.register('Theo'), ana = await api.register('Ana');
	const make = async (name, channel_type) => {
		const { status, body } = await api('/channels', { token: mina.token, body: { name, channel_type } });
		assert.equal(status, 200, JSON.stringify(body));
		return body.channelId ?? body.channel_id ?? body.id;
	};
	const room = await make('night-market', 'text'), lounge = await make('Lounge', 'voice');
	for (const person of [theo, ana]) await api(`/channels/${room}/join`, { token: person.token, body: {} });
	// Or the welcome page opens in front of the room after a reload.
	for (const person of [mina, theo, ana]) assert.equal((await api('/server-center/reception/complete', { token: person.token, body: {} })).status, 200);

	const errors = [];
	const open = async (context, person) => {
		const page = await app.tab(context, person);
		page.on('pageerror', (error) => errors.push(`${person.name}: ${error.message}`));
		return toTheRoom(page);
	};
	const toTheRoom = async (page) => {
		const box = page.getByPlaceholder('Message #night-market');
		for (let tries = 0; tries < 6 && !(await box.isVisible()); tries++) {
			const channels = page.locator('.mobile-bottom-nav .mnav-tab[data-nav="channels"]');
			if (await channels.isVisible()) await channels.click();
			await page.locator('nav.channel-sidebar').getByText('night-market', { exact: true }).filter({ visible: true }).first().click();
			await box.waitFor({ timeout: 3000 }).catch(() => {});
		}
		await box.waitFor();
		return page;
	};
	const computer = await app.device({ viewport: { width: 1360, height: 860 }, acceptDownloads: true, permissions: ['microphone'], timezoneId: 'Asia/Bangkok' });
	const pocket = await app.device({ ...phone, permissions: ['microphone'], timezoneId: 'Europe/Madrid' });
	const desk = await open(computer, mina), hand = await open(pocket, theo);
	const say = async (page, words) => { const box = page.getByPlaceholder('Message #night-market'); await box.fill(words); await page.getByRole('button', { name: 'Send message' }).click(); await page.locator('.messages').getByText(words).first().waitFor(); };
	await say(desk, 'The noodle stall said yes. Now we need a plan for Sunday.');
	const line = (page) => page.getByRole('region', { name: 'Next meeting' });
	const card = (page, title) => page.locator('.messages').getByRole('article', { name: title });
	const toast = (page, words) => page.locator('.w-toast').filter({ hasText: words });
	/** A notice comes only to whoever does not have the meeting before their eyes. */
	const elsewhere = async (page) => {
		const box = page.getByPlaceholder('Message #general');
		for (let tries = 0; tries < 6 && !(await box.isVisible()); tries++) {
			const channels = page.locator('.mobile-bottom-nav .mnav-tab[data-nav="channels"]');
			if (await channels.isVisible()) await channels.click();
			await page.locator('nav.channel-sidebar').getByText('general', { exact: true }).filter({ visible: true }).first().click();
			await box.waitFor({ timeout: 3000 }).catch(() => {});
		}
		await box.waitFor();
	};
	const back = async (page, words) => {
		await toast(page, words).waitFor({ timeout: 40_000 });
		await toast(page, words).getByRole('button', { name: 'Open' }).click();
		await page.getByPlaceholder('Message #night-market').waitFor();
	};
	const answer = (where, name) => where.getByRole('radio', { name, exact: true });
	const fits = async (page, where) => assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true, `${where} runs off the side`);

	// The lightest way stands above the form and says which voice room it goes to.
	await desk.getByRole('button', { name: 'Attach a file' }).first().click();
	const hop = desk.getByRole('menuitem', { name: /^Hop in now/ });
	assert.match(await hop.innerText(), /general/, 'it says where it goes');
	await app.picture(desk, 'meeting-clip');
	await desk.keyboard.press('Escape');

	// One person asks another, from the paperclip. Only the time is needed; the rest is folded.
	await desk.getByRole('button', { name: 'Attach a file' }).first().click();
	await desk.getByRole('menuitem', { name: 'Make a meeting', exact: true }).click();
	const form = desk.getByRole('dialog', { name: 'Make a meeting' });
	await form.getByRole('button', { name: 'Ask everybody here', exact: true }).waitFor();
	assert.equal(await form.getByRole('button', { name: 'Ask everybody here', exact: true }).isEnabled(), true, 'nothing has to be typed');
	await app.picture(desk, 'meeting-form-short');
	await form.getByLabel('What for').fill('Plan the stall');
	const day = await desk.evaluate(() => { const at = new Date(Date.now() + 2 * 86_400_000); return `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, '0')}-${String(at.getDate()).padStart(2, '0')}`; });
	await form.getByLabel('Day', { exact: true }).fill(day);
	await form.getByLabel('Time', { exact: true }).fill('20:00');
	await form.getByText('How long, where, a note, how long it stays').click();
	await form.getByRole('button', { name: /^Where/ }).click();
	await desk.getByRole('menuitemradio', { name: 'Lounge' }).click();
	await form.getByRole('radio', { name: 'Some people' }).click();
	await form.getByRole('combobox', { name: /Some people/ }).fill('the');
	await form.getByRole('option', { name: 'Theo' }).click();
	await form.getByLabel('Note (if you want)').fill('Who cooks, who sells, who drives.');
	// The day is there before anybody asks; longer than the room only if somebody says so.
	await form.getByText(/Gone on \w+, \w+ \d+/).waitFor();
	await form.getByRole('button', { name: /^Keep it/ }).click();
	await desk.getByRole('menuitemradio', { name: 'Kept 30 days' }).click();
	await desk.keyboard.press('Tab');
	await app.picture(desk, 'meeting-form');
	await elsewhere(hand);
	await form.getByRole('button', { name: 'Ask Theo', exact: true }).click();
	await form.waitFor({ state: 'detached' });
	await card(desk, 'Plan the stall').waitFor();
	await line(desk).getByText("You're coming").waitFor();
	const [saved] = (await api(`/meetings/${room}`, { token: mina.token, method: 'GET' })).body.meetings;
	assert.equal(new Date(saved.startsAtMillis).toISOString().slice(11, 16), '13:00', '20:00 in Bangkok');
	assert.equal(saved.voiceChannelId, lounge);
	assert.equal(saved.keepMillis, 30 * 1440 * MINUTE);
	await card(desk, 'Plan the stall').getByText(/^Gone on /).waitFor();
	ok('a meeting made from the paperclip stands between the messages and on top of the room');

	// The other hears of it, in their own clock, and answers.
	await back(hand, "Mina asks if you're coming: Plan the stall");
	await line(hand).getByText('Are you coming?').waitFor();
	// The same moment in the clock of a phone in Madrid, in summer as in winter.
	const inMadrid = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'Europe/Madrid' }).format(saved.startsAtMillis);
	await line(hand).getByText(new RegExp(inMadrid.replace(/\s/, '\\s'))).waitFor();
	await say(hand, 'Good. I can bring the van.');
	await fits(hand, 'the room on a phone');
	await line(hand).getByRole('button').first().click();
	const sheet = hand.getByRole('dialog', { name: 'The next meeting' });
	await answer(sheet, 'Coming').click();
	await card(desk, 'Plan the stall').locator('dd').filter({ hasText: /you and Theo|Theo and you/ }).waitFor();
	await fits(hand, 'the meeting on a phone');
	await app.picture(hand, 'meeting-phone-open');
	ok('the answer of one shows for the other');

	// Without a signal: shown at once, sent later.
	await pocket.setOffline(true);
	await answer(sheet, 'Maybe').click();
	await sheet.getByText("Kept here, sent when you're connected.").waitFor();
	assert.equal(await answer(sheet, 'Maybe').getAttribute('aria-checked'), 'true');
	await pocket.setOffline(false);
	await card(desk, 'Plan the stall').locator('div').filter({ hasText: /^Maybe\s*Theo$/ }).first().waitFor({ timeout: 60_000 });
	await sheet.getByText("Kept here, sent when you're connected.").waitFor({ state: 'detached' });
	await hand.keyboard.press('Escape');
	await sheet.waitFor({ state: 'detached' });
	ok('an answer without a signal shows at once and goes out later');
	await app.picture(desk, 'meeting-room');
	await app.picture(hand, 'meeting-phone');

	// Into the calendar of the phone, or as a file.
	const menu = async (title, item) => {
		await card(desk, title).getByRole('button', { name: 'What to do with this meeting' }).click();
		await desk.getByRole('menuitem', { name: item, exact: true }).click();
	};
	const [file] = await Promise.all([desk.waitForEvent('download'), menu('Plan the stall', "Put it in my phone's calendar")]);
	assert.equal(file.suggestedFilename(), 'Plan the stall.ics');
	const text = await readFile(await file.path(), 'utf8');
	assert.match(text, new RegExp(`DTSTART:${new Date(saved.startsAtMillis).toISOString().replace(/[-:]|\.\d{3}/g, '')}\r\n`));
	assert.match(text, /LOCATION:Lounge\\, Wabi\r\n/);
	ok('the calendar file says the right moment');

	const [notes] = await Promise.all([desk.waitForEvent('download'), menu('Plan the stall', 'Save as a file')]);
	assert.equal(notes.suggestedFilename(), 'Plan the stall.md');
	assert.match(await readFile(await notes.path(), 'utf8'), /^# Plan the stall\n\n[^]*#night-market, Lounge\n\nWho cooks, who sells, who drives\.\n\n- Coming: Mina\n- Maybe: Theo\n$/);
	ok('the notes go along as a file');

	// Another time asks again.
	await menu('Plan the stall', 'Move or change');
	const change = desk.getByRole('dialog', { name: 'Change the meeting' });
	assert.equal(await change.getByLabel('Time', { exact: true }).inputValue(), '20:00');
	await change.getByLabel('Time', { exact: true }).fill('21:30');
	await card(hand, 'Plan the stall').getByRole('radiogroup').scrollIntoViewIfNeeded();
	await change.getByRole('button', { name: 'Move and ask again' }).click();
	await change.waitFor({ state: 'detached' });
	await line(hand).getByText('Are you coming?').waitFor();
	await card(desk, 'Plan the stall').getByText(/^Moved, it was/).waitFor();
	// A notice would cover the very buttons it is about. Nor does it come later, in another room.
	await hand.waitForTimeout(1500);
	assert.equal(await toast(hand, /Plan the stall/).count(), 0, 'a notice over the meeting somebody is looking at');
	await elsewhere(hand);
	await hand.waitForTimeout(1500);
	assert.equal(await toast(hand, /Plan the stall/).count(), 0, 'told of what was in sight');
	await toTheRoom(hand);
	await api(`/meetings/${room}/${saved.meetingId}/answer`, { token: ana.token, body: { coming: 'maybe', forMove: saved.moves + 1 } });
	await card(hand, 'Plan the stall').getByText('Ana').waitFor({ timeout: 20_000 });
	assert.equal(await toast(hand, /Plan the stall/).count(), 0, 'told twice');
	ok('a moved meeting asks everybody again');

	// One that begins soon: the knock, the button into the voice room, "I'm late".
	const soon = await api(`/meetings/${room}`, { token: mina.token, body: { operationId: randomUUID(), title: 'Taste the soup', startsAtMillis: Date.now() + 8 * MINUTE, lengthMinutes: 30, voiceChannelId: lounge } });
	assert.equal(soon.status, 200, JSON.stringify(soon.body));
	await line(hand).getByText('Taste the soup').waitFor();
	await line(hand).getByRole('button', { name: 'Join', exact: true }).waitFor();
	await elsewhere(hand);
	await api(`/meetings/${room}/${soon.body.meetingId}/answer`, { token: theo.token, body: { coming: 'yes', forMove: 0 } });
	await back(hand, /Taste the soup begins in \d minutes/);
	await card(hand, 'Taste the soup').getByRole('button', { name: "I'm 5 minutes late" }).click();
	await card(desk, 'Taste the soup').getByText('Theo (5 minutes late)').waitFor();
	await card(desk, 'Taste the soup').getByRole('button', { name: 'Join in Lounge' }).waitFor();
	await app.picture(desk, 'meeting-begins');
	await app.picture(hand, 'meeting-phone-begins');
	ok('what begins soon says so and has the way into the voice room');

	// Cancelled: whoever counted on it hears of it and sees it crossed out.
	await menu('Taste the soup', 'Cancel the meeting');
	await desk.getByRole('alertdialog').or(desk.getByRole('dialog')).getByRole('button', { name: 'Cancel the meeting' }).click();
	await toast(hand, /Taste the soup, .*, was cancelled/).waitFor();
	await card(hand, 'Taste the soup').getByText('Cancelled', { exact: true }).waitFor();
	assert.equal(await card(hand, 'Taste the soup').getByRole('radio').count(), 0);
	await line(hand).getByText('Plan the stall').waitFor();
	ok('a cancelled meeting is told and crossed out');

	// Still there after a reload; the same in Spanish and Thai.
	await hand.reload();
	await hand.locator('.mobile-bottom-nav').waitFor({ timeout: 90_000 });
	await toTheRoom(hand);
	await line(hand).getByText('Plan the stall').waitFor({ timeout: 90_000 });
	for (const code of ['es', 'th']) {
		await app.setLanguage(hand, code);
		await hand.waitForTimeout(300);
		await fits(hand, `the room in ${code}`);
		await app.picture(hand, `meeting-phone-${code}`);
	}
	ok('it stays over a reload, in every language');

	// Into the voice room: one from the line on top, who has never been in it, the other without any meeting.
	await app.setLanguage(hand, 'en');
	const starts = await api(`/meetings/${room}`, { token: mina.token, body: { operationId: randomUUID(), title: 'Count the lamps', startsAtMillis: Date.now() + MINUTE, lengthMinutes: 30, voiceChannelId: lounge } });
	assert.equal(starts.status, 200, JSON.stringify(starts.body));
	await line(hand).getByText('Count the lamps').waitFor();
	await line(hand).getByRole('button', { name: 'Join', exact: true }).click();
	await desk.locator('nav.channel-sidebar').getByText('Theo', { exact: true }).waitFor({ timeout: 30_000 });
	await desk.getByRole('button', { name: 'Attach a file' }).first().click();
	assert.match(await hop.innerText(), /Lounge/, 'where somebody already is');
	await hop.click();
	await desk.getByRole('group', { name: 'Voice: Lounge' }).waitFor({ timeout: 30_000 });
	await desk.getByRole('group', { name: 'Voice: Lounge' }).getByText('Connecting').waitFor({ state: 'hidden', timeout: 30_000 });
	await desk.waitForTimeout(1500);
	await app.picture(desk, 'meeting-hopped-in');
	await app.picture(hand, 'meeting-phone-hopped-in');
	ok('both are in the voice room, one from the meeting and one with "Hop in now"');

	// An older server knows no meetings: then nothing offers them.
	const older = await app.device();
	await older.route('**/api/meetings**', (route) => route.fulfill({ status: 404, contentType: 'application/json', body: '{}' }));
	const asked = older.waitForEvent('response', (response) => response.url().endsWith('/api/meetings') && response.status() === 404);
	const old = await open(older, ana);
	await asked;
	await old.getByRole('button', { name: 'Attach a file' }).first().click();
	await old.getByRole('menuitem').first().waitFor();
	assert.equal(await old.getByRole('menuitem', { name: 'Make a meeting' }).count(), 0);
	assert.equal(await line(old).count(), 0);
	ok('an older server offers none');

	assert.deepEqual(errors, []);
	console.log('room meetings browser smoke passed');
} catch (error) {
	await app.failed();
	throw error;
} finally {
	await app.stop();
}
