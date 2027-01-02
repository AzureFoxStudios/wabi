// "When can you?" with two people on a real, empty server: one looks for an hour on a computer and paints theirs with
// the mouse, the other marks theirs on a phone with a finger, also without a signal, and the first takes an hour.
// WABI_SMOKE_SCREENSHOTS names a folder for pictures.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startApp } from './signed-in-page.mjs';

const app = await startApp(chromium);
const { api } = app;
const ok = (what) => console.log(`ok  ${what}`);

try {
	const mina = await api.register('Mina');
	assert.equal((await api('/admin/policies/auth_policy', { token: mina.token, body: { mode: 'open', allowGuest: true, allowRegister: true, emailVerifyRequired: false } })).status, 200);
	const theo = await api.register('Theo'), ana = await api.register('Ana');
	const made = await api('/channels', { token: mina.token, body: { name: 'night-market', channel_type: 'text' } });
	assert.equal(made.status, 200, JSON.stringify(made.body));
	const room = made.body.channelId ?? made.body.channel_id ?? made.body.id;
	for (const person of [theo, ana]) await api(`/channels/${room}/join`, { token: person.token, body: {} });
	// Or the welcome page opens in front of the room after a reload.
	for (const person of [mina, theo, ana]) assert.equal((await api('/server-center/reception/complete', { token: person.token, body: {} })).status, 200);

	const errors = [];
	const toTheRoom = async (page) => {
		const box = page.getByPlaceholder('Message #night-market');
		for (let tries = 0; tries < 6 && !(await box.isVisible()); tries++) {
			const channels = page.locator('.mobile-bottom-nav .mnav-tab[data-nav="channels"]');
			if (await channels.isVisible()) await channels.click();
			await page.locator('nav.channel-sidebar').getByText('night-market', { exact: true }).filter({ visible: true }).first().click();
			await box.waitFor({ timeout: 3000 }).catch(() => {});
		}
		await box.waitFor();
	};
	const open = async (context, person) => {
		const page = await app.tab(context, person);
		page.on('pageerror', (error) => errors.push(`${person.name}: ${error.message}`));
		await toTheRoom(page);
		return page;
	};
	const computer = await app.device({ viewport: { width: 1360, height: 900 }, timezoneId: 'Asia/Bangkok' });
	const pocket = await app.device({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, timezoneId: 'Europe/Madrid' });
	const desk = await open(computer, mina), hand = await open(pocket, theo);
	const line = (page, name = 'Looking for an hour') => page.getByRole('region', { name });
	const card = (page, title) => page.locator('.messages').getByRole('article', { name: title });
	const toast = (page, words) => page.locator('.w-toast').filter({ hasText: words });
	const week = (page) => page.getByRole('dialog', { name: 'When can you?' });
	const body = (page) => week(page).locator('.base-modal__body');
	const marks = (page) => body(page).locator('.field[aria-pressed="true"], .hour[aria-pressed="true"]').count();
	const fits = async (page, where) => assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true, `${where} runs off the side`);
	const fillForm = async (title) => {
		await desk.getByRole('button', { name: 'Attach a file' }).first().click();
		await desk.getByRole('menuitem', { name: 'Make a meeting', exact: true }).click();
		const form = desk.getByRole('dialog', { name: 'Make a meeting' });
		await form.getByLabel('What for').fill(title);
		return form;
	};

	// Whoever knows the hour sees the two fields as ever; the other way is one press.
	const form = await fillForm('Plan the stall');
	assert.equal(await form.locator('input:visible').count(), 3, 'what for, day and time, and no field more');
	await form.getByRole('button', { name: /^Don't know when/ }).click();
	assert.equal(await form.getByLabel('Time', { exact: true }).count(), 0);
	await form.getByRole('radio', { name: 'Week after' }).click();
	await form.getByRole('radio', { name: 'Some people' }).click();
	await form.getByRole('combobox', { name: /Some people/ }).fill('the');
	await form.getByRole('option', { name: 'Theo' }).click();
	await desk.keyboard.press('Tab');
	await app.picture(desk, 'hours-form');
	await form.getByRole('button', { name: 'Ask Theo', exact: true }).click();
	await form.waitFor({ state: 'detached' });
	ok('looking for an hour is one press in the form');

	// Whoever asks marks first. A mouse paints.
	await week(desk).waitFor();
	await week(desk).getByText('1 hour with Theo').waitFor();
	const cells = body(desk).locator('.hour');
	const spot = async (day, hour) => { const at = cells.nth((hour - 6) * 7 + day); await at.scrollIntoViewIfNeeded(); const box = await at.boundingBox(); return [box.x + box.width / 2, box.y + box.height / 2]; };
	await desk.mouse.move(...await spot(1, 20)); await desk.mouse.down();
	await desk.mouse.move(...await spot(3, 22), { steps: 8 }); await desk.mouse.up();
	assert.equal(await marks(desk), 9, 'three days by three hours');
	await cells.nth((20 - 6) * 7 + 2).click();
	assert.equal(await marks(desk), 8, 'a click takes one away');
	await cells.nth((20 - 6) * 7 + 2).focus(); await desk.keyboard.press('Space');
	assert.equal(await marks(desk), 9, 'the keyboard marks too');
	await app.picture(desk, 'hours-week');
	await week(desk).getByRole('button', { name: 'Send', exact: true }).click();
	await week(desk).waitFor({ state: 'detached' });
	await card(desk, 'Plan the stall').getByText('1 of 2 answered').waitFor();
	await card(desk, 'Plan the stall').getByText('Not yet: Theo').waitFor();
	ok('a mouse paints, and the card says who is missing');

	// On the phone the line goes right to the week, in this person's own clock.
	const say = card(hand, 'Plan the stall').getByRole('button', { name: 'Say when you can' });
	await say.waitFor();
	await hand.waitForTimeout(1500);
	assert.equal(await toast(hand, 'Mina asks when you can').count(), 0, 'no notice over the question somebody is looking at');
	await say.tap({ trial: true });
	await app.picture(hand, 'hours-phone-asked');
	await line(hand).getByText('When can you?').waitFor();
	await line(hand).getByRole('button').first().tap();
	await week(hand).waitFor();
	await hand.waitForTimeout(500);
	const finger = await pocket.newCDPSession(hand);
	const touch = (type, x, y) => finger.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }] });
	const swipe = async (from, up, hold = 0) => {
		const box = await from.boundingBox(), x = box.x + box.width / 2, y = box.y + box.height / 2;
		await touch('touchStart', x, y); await hand.waitForTimeout(hold);
		for (let step = 1; step <= 12; step++) { await touch('touchMove', x, y - (up * step) / 12); await hand.waitForTimeout(16); }
		await touch('touchEnd'); await hand.waitForTimeout(500);
	};
	const scrolled = () => body(hand).evaluate((one) => one.scrollTop);
	const toTop = () => body(hand).evaluate((one) => one.scrollTo(0, 0));
	const send = await week(hand).getByRole('button', { name: 'Send', exact: true }).boundingBox();
	assert.ok(send.y + send.height <= 844, 'Send is on the screen without scrolling');
	// Seven days, the sentence and the switch fit on a small phone too, or nobody finds the single hours.
	for (const [width, height] of [[360, 640], [390, 844]]) {
		await app.resize(hand, { width, height });
		await hand.waitForTimeout(300);
		const [high, room] = await body(hand).evaluate((one) => [one.scrollHeight, one.clientHeight]);
		await app.picture(hand, `hours-phone-${width}`);
		assert.ok(high <= room + 1, `${width}x${height}: ${high} in ${room}`);
	}
	// 20 to 23 in Bangkok is an afternoon in Madrid.
	const afternoons = body(hand).getByRole('button', { name: /, Afternoon/ });
	await body(hand).getByRole('button', { name: /, Afternoon, 1 others can/ }).first().waitFor();
	for (const n of [1, 2]) await afternoons.nth(n).tap();
	assert.equal(await marks(hand), 2);
	await swipe(afternoons.nth(4), 200);
	assert.equal(await marks(hand), 2, 'a finger that moves marks nothing');
	await fits(hand, 'the week on a phone');
	await app.picture(hand, 'hours-phone-fields');
	await app.resize(hand, { width: 360, height: 640 });
	await body(hand).getByRole('button', { name: 'Nights too' }).tap();
	await hand.waitForTimeout(300);
	assert.ok(await body(hand).locator('.top').evaluateAll((tops) => tops.every((top) => top.scrollWidth <= top.clientWidth + 1)), 'the times on top run into each other');
	await app.picture(hand, 'hours-phone-nights');
	await app.resize(hand, { width: 390, height: 844 });
	await week(hand).getByRole('radio', { name: 'Single hours' }).tap();
	await hand.waitForTimeout(300);
	const before = await marks(hand), cell = body(hand).locator('.hour').nth(80);
	for (const hold of [0, 900]) {
		await toTop();
		await swipe(cell, 220, hold);
		assert.equal(await marks(hand), before, `a finger that moves after ${hold} ms marks nothing`);
		assert.ok(await scrolled() > 60, 'and it scrolls');
	}
	assert.ok((await body(hand).locator('.hours .top').first().boundingBox()).y >= (await body(hand).boundingBox()).y - 1, 'the days stay in sight');
	await app.picture(hand, 'hours-phone-single');
	ok('a finger marks by tapping and scrolls by moving');

	// Without a signal: kept here, sent later. Whoever asked is in another room meanwhile.
	await desk.locator('nav.channel-sidebar').getByText('general', { exact: true }).filter({ visible: true }).first().click();
	await desk.getByPlaceholder('Message #general').waitFor();
	await pocket.setOffline(true);
	await week(hand).getByRole('button', { name: 'Send', exact: true }).tap();
	await week(hand).waitFor({ state: 'detached' });
	await card(hand, 'Plan the stall').getByText("Kept here, sent when you're connected.").waitFor({ timeout: 60_000 });
	await card(hand, 'Plan the stall').getByText('2 of 2 answered').waitFor();
	await pocket.setOffline(false);
	await card(hand, 'Plan the stall').getByText("Kept here, sent when you're connected.").waitFor({ state: 'detached', timeout: 60_000 });
	ok('hours marked without a signal go out later');

	// Everybody answered: whoever asked hears of it and takes an hour.
	const ready = toast(desk, 'Everybody said when they can: Plan the stall');
	await ready.waitFor({ timeout: 30_000 });
	await ready.getByRole('button', { name: 'Open' }).click();
	await line(desk).getByText('Pick the hour').waitFor();
	const offers = card(desk, 'Plan the stall').getByRole('listitem');
	await offers.first().getByText('Everybody can').waitFor();
	assert.equal(await card(hand, 'Plan the stall').getByRole('button', { name: /^Take / }).count(), 0, 'only whoever asked picks');
	await app.picture(desk, 'hours-pick');
	await app.picture(hand, 'hours-phone-room');
	await fits(hand, 'the question on a phone');
	// 20:00 or later: the line offers every half hour in between.
	await offers.first().getByRole('button', { name: /^Begins at/ }).click();
	await desk.getByRole('menuitemradio', { name: /^9:00\sPM$/ }).click();
	await offers.first().getByRole('button', { name: /^Take / }).click();
	await card(desk, 'Plan the stall').getByText("Coming", { exact: true }).first().waitFor();
	assert.equal(await line(desk).count(), 0);
	assert.equal(await toast(desk, 'Everybody said when they can').count(), 0, 'told twice');
	await line(desk, 'Next meeting').getByText("You're coming").waitFor();
	const { meetings, questions } = (await api(`/meetings/${room}`, { token: mina.token, method: 'GET' })).body;
	assert.deepEqual(questions, [], 'the question is gone');
	assert.equal(new Date(meetings[0].startsAtMillis).toISOString().slice(11, 16), '14:00', '21:00 in Bangkok');
	assert.deepEqual(meetings[0].askedUserIds, [theo.id]);
	await card(desk, 'Plan the stall').locator('dl > div').filter({ hasText: /^Said they can\s*Theo$/ }).waitFor();
	assert.equal(await card(desk, 'Plan the stall').getByText('No answer yet').count(), 0);
	await app.picture(desk, 'hours-taken');
	// A yes to "I could" is no yes to this evening: the other is asked.
	await line(hand, 'Next meeting').getByText('Are you coming?').waitFor({ timeout: 30_000 });
	await card(hand, 'Plan the stall').getByRole('radio', { name: 'Coming', exact: true }).click();
	await card(desk, 'Plan the stall').getByText('Said they can').waitFor({ state: 'detached' });
	ok('an hour is taken with one press and becomes a meeting');

	// Only how many, and for the whole room. The next week begins as the last one was marked.
	const second = await fillForm('Taste the soup');
	await second.getByRole('button', { name: /^Don't know when/ }).click();
	await second.getByRole('radio', { name: 'Both' }).click();
	await second.getByText('How long, where, a note, how long it stays').click();
	await second.getByRole('radio', { name: 'Only how many' }).click();
	await second.getByRole('button', { name: 'Ask everybody here', exact: true }).click();
	await week(desk).getByText('Marked as last time.').waitFor();
	await week(desk).getByRole('button', { name: 'Send', exact: true }).click();
	await line(hand).getByText('Taste the soup').waitFor({ timeout: 30_000 });
	await line(hand).getByRole('button').first().tap();
	await body(hand).locator('.count').first().waitFor();
	assert.equal(await body(hand).locator('.dots').count(), 0);
	await week(hand).getByRole('button', { name: 'None of these work' }).tap();
	await card(hand, 'Taste the soup').getByText('2 answered').waitFor();
	assert.equal(await card(hand, 'Taste the soup').getByText(/Mina/).count(), 0, 'nobody is named');
	ok('only numbers when names are off');

	for (const code of ['es', 'th']) {
		await app.setLanguage(hand, code);
		await hand.waitForTimeout(300);
		await fits(hand, `the room in ${code}`);
		await card(hand, 'Taste the soup').getByRole('button').first().tap();
		await hand.locator('.base-modal__body').waitFor();
		await hand.waitForTimeout(500);
		const [wide, room] = await hand.locator('.base-modal__body').evaluate((one) => [one.scrollWidth, one.clientWidth]);
		assert.ok(wide <= room, `the week in ${code} is cut off`);
		await app.picture(hand, `hours-phone-${code}`);
		await hand.keyboard.press('Escape');
		await hand.locator('.base-modal__body').waitFor({ state: 'detached' });
	}
	ok('it fits in every language');

	// Thrown away: gone for everybody.
	await card(desk, 'Taste the soup').getByRole('button', { name: 'Throw it away' }).click();
	await desk.getByRole('alertdialog').or(desk.getByRole('dialog')).getByRole('button', { name: 'Throw it away' }).click();
	await card(desk, 'Taste the soup').waitFor({ state: 'detached' });
	await app.setLanguage(hand, 'en');
	await card(hand, 'Taste the soup').waitFor({ state: 'detached', timeout: 30_000 });
	ok('thrown away, it is gone for everybody');

	// A server from before it has meetings and no questions: the form is as it was.
	const older = await app.device();
	await older.route('**/api/meetings', async (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ meetings: [], nowMillis: Date.now() }) }));
	const old = await app.tab(older, ana);
	await toTheRoom(old);
	await old.getByRole('button', { name: 'Attach a file' }).first().click();
	await old.getByRole('menuitem', { name: 'Make a meeting', exact: true }).click();
	await old.getByRole('dialog', { name: 'Make a meeting' }).getByLabel('What for').waitFor();
	assert.equal(await old.getByRole('button', { name: /^Don't know when/ }).count(), 0);
	ok('an older server offers only day and time');

	assert.deepEqual(errors, []);
	console.log('meeting hours browser smoke passed');
} catch (error) {
	await app.failed();
	throw error;
} finally {
	await app.stop();
}
