// The owner's list of invitations and what a friend sees behind a link that lets nobody in any more.
// The list in Settings › Admin and behind "Invite a friend": where each link stands, who came in with it,
// a new one, copying again, taking back, more time, the same on a phone and in every language.
// The server's part of `/api/invites` is played here (core/crates/wabi-server/tests/invitations_contract.rs
// has the real one). WABI_SMOKE_SCREENSHOTS names a folder for pictures.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startApp } from './signed-in-page.mjs';
import { openSettings } from './smoke-shell.mjs';
import { waitForState } from './office-state-wait.mjs';

// A link only leads to an address others can reach: the browser takes this made-up one for the machine itself.
const app = await startApp(chromium, {}, ['--host-resolver-rules=MAP 192.168.77.7 127.0.0.1']);
const { api } = app;
/** After whatever still fades in. */
const picture = async (target, name) => { await new Promise((done) => setTimeout(done, 500)); await app.picture(target, name); };
const [HOME, PAGE] = [app.server.origin, app.address].map((address) => `http://192.168.77.7:${new URL(address).port}`);
// A folder of sharp pictures is large: WABI_SMOKE_SHARP=1 when they are for showing.
const deviceScaleFactor = process.env.WABI_SMOKE_SHARP ? 2 : 1;
const now = Math.floor(Date.now() / 1000), HOUR = 3600, DAY = 24 * HOUR;
const secret = (id) => Buffer.from(id.padEnd(32, '.')).toString('hex');

try {
	const owner = { ...await api.register('owner_fixture'), origin: HOME };
	const [mia, ben, aom] = [await api.register('Mia'), await api.register('Ben'), await api.register('Aom')];
	const met = (person, ago) => ({ userId: person.id, name: person.name, at: now - ago });
	const roles = await api('/server-center/community-roles', { token: owner.token, method: 'PUT', body: { expectedRevision: 0, channelRoles: {}, roles: [['community-helpers', 'Helpers'], ['community-cooks', 'Cooks']].map(([id, name]) => ({ id, name, description: '' })) } });
	assert.equal(roles.status, 200, JSON.stringify(roles.body));
	const one = (id, more) => ({ id, state: 'waiting', expiresAt: now + 5 * DAY, forever: false, uses: 1, noLimit: false, used: 0, consumed: false, revoked: false, roleId: null, roleGone: false, fromAfar: false, copy: 'ready', madeAt: now - DAY, opened: 0, joined: [], ...more });
	const start = () => [
		one('noor', { for: 'Noor', madeAt: now - 2 * HOUR }),
		one('class', { for: 'Class 4b', uses: 25, used: 3, opened: 9, lastOpenedAt: now - HOUR, madeAt: now - 2 * DAY, joined: [met(mia, DAY), met(ben, 5 * HOUR), { userId: 9999, name: null, at: now - HOUR }] }),
		one('forum', { for: 'Pinned in the book club', forever: true, expiresAt: 253402300799, noLimit: true, uses: 4294967295, used: 1, opened: 31, lastOpenedAt: now - 2 * HOUR, madeAt: now - 9 * DAY, joined: [met(aom, 3 * DAY)] }),
		one('before', { copy: 'older', uses: 5, used: 2, madeAt: undefined, opened: undefined, joined: undefined }),
		one('grandpa', { for: 'Grandpa', state: 'ran_out', expiresAt: now - 3 * DAY, opened: 2, lastOpenedAt: now - 4 * DAY, madeAt: now - 10 * DAY }),
		one('mia', { for: 'Mia', state: 'used', used: 1, consumed: true, opened: 1, lastOpenedAt: now - 6 * DAY, madeAt: now - 7 * DAY, joined: [met(mia, 6 * DAY)] }),
		one('wrong', { state: 'taken_back', revoked: true, madeAt: now - 8 * DAY })
	];
	let links = start(), closed = false, unreadable = false;
	const asked = [];
	/** The next wish this is true for gets no link. */
	let refuse = () => false;
	/** What was asked last, without the page's own number for it. */
	const wished = () => { const { once, ...rest } = asked.at(-1)[3]; assert.match(once, /^[0-9a-f]{32}$/); return rest; };

	async function play(page) {
		await page.route(/\/api\/invites(\/|$)/, async (route) => {
			const request = route.request(), [id, what] = new URL(request.url()).pathname.split('/').slice(3), method = request.method();
			if (method === 'OPTIONS') return route.fallback();
			const body = request.postDataJSON(), headers = { 'access-control-allow-origin': '*' };
			const json = (json, status = 200) => route.fulfill({ status, json, headers });
			const link = links.find((each) => each.id === id);
			if (method !== 'GET') asked.push([method, id ?? '', what ?? '', body]);
			if (method === 'GET') return json({ now, invites: links, joiningClosed: closed, notesUnreadable: unreadable });
			if (!id) {
				if (refuse(body)) { refuse = () => false; return json({ error: 'Too many open invitations' }, 409); }
				const made = one(`new-${links.length}`, { for: body.for, uses: body.noLimit ? 4294967295 : body.uses, noLimit: !!body.noLimit, forever: !!body.forever, expiresAt: body.forever ? 253402300799 : now + body.expiresInHours * HOUR, madeAt: now });
				links = [made, ...links];
				return json({ id: made.id, token: secret(made.id), expiresAt: made.expiresAt, uses: made.uses, forever: made.forever, noLimit: made.noLimit });
			}
			if (what === 'link') return json({ id, token: secret(id) });
			if (what === 'remove') { links = links.filter((each) => each !== link); return json({ removed: id }); }
			if (method === 'DELETE') { Object.assign(link, { state: 'taken_back', revoked: true }); return json({ revoked: id }); }
			if (body.for !== undefined) link.for = body.for;
			if (body.places) link.uses = link.used + body.places;
			if (body.expiresInHours) link.expiresAt = now + body.expiresInHours * HOUR;
			link.state = 'waiting';
			return json({ changed: id });
		});
	}
	const atHome = (device) => device.addInitScript((origin) => sessionStorage.setItem('wabi.serverUrlSession', origin), HOME);
	const row = (page, name) => page.locator('.invitation').filter({ has: page.locator('.name').getByText(name, { exact: true }) });
	const noOverflow = async (page, where) => assert.deepEqual(await page.locator(where).evaluateAll((parts) => parts.filter((part) => part.scrollWidth > part.clientWidth + 1).map((part) => part.className)), [], `${where} is too wide`);
	const copiedText = (page) => page.evaluate(() => navigator.clipboard.readText());

	const device = await app.device({ deviceScaleFactor });
	await device.grantPermissions(['clipboard-read', 'clipboard-write']);
	await atHome(device);
	const page = await app.tab(device, owner);
	await play(page);
	await openSettings(page, 'Admin');

	// Where every link went.
	await row(page, 'Class 4b').waitFor();
	assert.deepEqual(await page.locator('.invitation .name').allTextContents(), ['Noor', 'Class 4b', 'Pinned in the book club', 'Older link']);
	await row(page, 'Noor').getByText('Waiting', { exact: true }).waitFor();
	await row(page, 'Noor').getByText('Not opened yet', { exact: false }).waitFor();
	await row(page, 'Class 4b').getByText('3 of 25 joined', { exact: false }).waitFor();
	await row(page, 'Class 4b').getByText('Opened 9 times', { exact: false }).waitFor();
	await row(page, 'Class 4b').getByText('Deleted account', { exact: true }).waitFor();
	await row(page, 'Pinned in the book club').getByText('1 person joined · Works forever', { exact: true }).waitFor();
	assert.equal(await row(page, 'Older link').getByRole('button', { name: 'Copy again' }).count(), 0);
	await row(page, 'Older link').getByText('The link itself still works.', { exact: false }).waitFor();
	await row(page, 'Older link').getByText("2 people whose names we don't have", { exact: true }).waitFor();
	await page.getByRole('button', { name: 'Ended (3)' }).click();
	await row(page, 'Grandpa').getByText('Ran out', { exact: true }).waitFor();
	await row(page, 'Mia').getByText('Used', { exact: true }).waitFor();
	await noOverflow(page, '.admin-join, .invitation');
	await app.resize(page, { width: 1280, height: 1500 });
	await page.locator('.admin-join__invitations').evaluate((title) => title.scrollIntoView({ block: 'start' }));
	await picture(page, '01-settings');
	await page.getByRole('button', { name: 'Ended (3)' }).evaluate((title) => title.scrollIntoView({ block: 'start' }));
	await picture(page, '01-ended');
	await app.resize(page, { width: 1280, height: 900 });

	// A name opens that person's card.
	await row(page, 'Class 4b').getByRole('button', { name: 'Ben', exact: true }).click();
	const card = page.locator('.user-popout, [class*=popout]').filter({ hasText: 'Ben' }).first();
	await card.waitFor();
	await picture(page, '02-card');
	await page.keyboard.press('Escape');
	await card.waitFor({ state: 'hidden' });
	assert.ok(await page.getByRole('dialog', { name: 'Settings', exact: true }).isVisible(), 'Escape closes the card, not the window below it');

	// The same link again.
	await row(page, 'Noor').getByRole('button', { name: 'Copy again' }).click();
	await row(page, 'Noor').getByRole('button', { name: 'Copied' }).waitFor();
	assert.equal(await copiedText(page), `${HOME}/join#invite=${secret('noor')}`);

	// More time for one that ran out: the same link lives again.
	await row(page, 'Grandpa').getByRole('button', { name: 'Use it again…' }).click();
	await picture(row(page, 'Grandpa'), '03-again');
	await row(page, 'Grandpa').getByRole('button', { name: 'Save' }).click();
	await row(page, 'Grandpa').getByText('Waiting', { exact: true }).waitFor();
	assert.deepEqual(asked.at(-1), ['PATCH', 'grandpa', '', { expiresInHours: 168 }]);
	// A used one needs a place, not time.
	await row(page, 'Mia').getByRole('button', { name: 'Use it again…' }).click();
	await row(page, 'Mia').getByRole('button', { name: 'Save' }).click();
	await row(page, 'Mia').getByText('1 of 2 joined', { exact: false }).waitFor();
	assert.deepEqual(asked.at(-1), ['PATCH', 'mia', '', { places: 1 }]);

	// Taken back only after a question, from the button and from the right mouse button.
	const sure = (name) => page.getByRole('alertdialog').getByRole('button', { name, exact: true });
	await row(page, 'Noor').getByRole('button', { name: 'Take back' }).click();
	await page.getByRole('alertdialog').getByRole('button', { name: 'Cancel' }).click();
	assert.ok(!asked.some(([method]) => method === 'DELETE'));
	await row(page, 'Noor').click({ button: 'right', position: { x: 20, y: 8 } });
	await picture(page, '04-menu');
	await page.getByRole('menuitem', { name: 'Take back' }).click();
	await sure('Take back').click();
	await row(page, 'Noor').getByText('Taken back', { exact: true }).waitFor();
	assert.equal(await row(page, 'Noor').getByRole('button', { name: 'Use it again…' }).count(), 0, 'taken back is final');
	await row(page, 'Noor').getByRole('button', { name: 'Remove from the list' }).click();
	await sure('Remove from the list').click();
	await row(page, 'Noor').waitFor({ state: 'detached' });

	// A new one.
	await page.getByRole('button', { name: 'New invitation' }).click();
	await page.getByLabel('Who is it for?').fill('Sam from work');
	await picture(page, '05-form');
	await page.getByRole('button', { name: 'Make the link' }).click();
	await page.getByText('Ready to send').waitFor();
	assert.deepEqual(wished(), { expiresInHours: 168, uses: 1, for: 'Sam from work' });
	assert.match(await page.locator('#invite-result').inputValue(), /\/join#invite=[0-9a-f]{64}$/);
	await page.locator('.invitation-qr img').waitFor();
	await page.locator('.admin-join__invitations').evaluate((title) => title.scrollIntoView({ block: 'start' }));
	await picture(page, '06-made');
	await page.getByRole('button', { name: 'Done' }).click();
	await row(page, 'Sam from work').waitFor();
	// For a whole club, without an end.
	await page.getByRole('button', { name: 'New invitation' }).click();
	await page.getByRole('button', { name: /^For how many people/ }).click();
	await page.getByRole('menuitemradio', { name: 'No limit' }).click();
	await page.getByRole('button', { name: /^For how long/ }).click();
	await page.getByRole('menuitemradio', { name: 'Forever' }).click();
	await page.getByText('Anybody who gets hold of this link can join', { exact: false }).waitFor();
	await page.getByRole('button', { name: 'Make the link' }).click();
	await page.getByText('Ready to send').waitFor();
	assert.deepEqual(wished(), { forever: true, noLimit: true });
	await page.getByRole('button', { name: 'Done' }).click();
	// A number of their own, and an answer that did not come: the next press sends the same wish with the same number.
	await page.getByRole('button', { name: 'New invitation' }).click();
	await page.getByRole('button', { name: /^For how many people/ }).click();
	await page.getByRole('menuitemradio', { name: 'Another number…' }).click();
	const people = page.getByLabel('How many people', { exact: true });
	assert.equal(await people.inputValue(), '10');
	await people.fill('501');
	const sent = asked.length;
	await page.getByRole('button', { name: 'Make the link' }).click();
	assert.equal(asked.length, sent, 'more than the server takes goes nowhere');
	await people.fill('30');
	await page.getByRole('button', { name: /^For how long/ }).click();
	await page.getByRole('menuitemradio', { name: 'Another number…' }).click();
	await page.getByLabel('How many days', { exact: true }).fill('3');
	await picture(page, '06-own-number');
	refuse = () => true;
	await page.getByRole('button', { name: 'Make the link' }).click();
	await page.getByText('Too many links are open. Take one back first.').waitFor();
	const before = asked.at(-1)[3];
	await page.getByRole('button', { name: 'Make the link' }).click();
	await page.getByText('Ready to send').waitFor();
	assert.deepEqual(wished(), { expiresInHours: 72, uses: 30 });
	assert.equal(asked.at(-1)[3].once, before.once);
	// Two roles, two links, and one of them is not made: the page says which one and makes only that one.
	await page.getByRole('button', { name: 'Done' }).click();
	await page.getByRole('button', { name: 'New invitation' }).click();
	await page.getByRole('button', { name: 'Give a role' }).click();
	for (const name of ['Helpers', 'Cooks']) await page.getByRole('checkbox', { name, exact: true }).check();
	refuse = ({ roleId }) => roleId === 'community-cooks';
	await page.getByRole('button', { name: 'Make 2 links' }).click();
	await page.getByText('No link yet for: Cooks. Too many links are open. Take one back first.').waitFor();
	await picture(page, '06-one-missing');
	await page.getByRole('button', { name: 'Try these again' }).click();
	await page.getByLabel('Link for Cooks').waitFor();
	assert.equal(await page.getByText('No link yet for', { exact: false }).count(), 0);
	const two = asked.slice(-3).map(([, , , body]) => [body.roleId, body.once]);
	assert.deepEqual(two.map(([role]) => role), ['community-helpers', 'community-cooks', 'community-cooks']);
	assert.ok(two[1][1] === two[2][1] && two[0][1] !== two[1][1]);
	// A browser that gives nobody the clipboard: the link stands there, to be copied by hand.
	await page.getByRole('button', { name: 'Done' }).click();
	await page.evaluate(() => {
		Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: () => Promise.reject(new Error('no')) } });
		document.execCommand = () => false;
	});
	await row(page, 'Class 4b').getByRole('button', { name: 'Copy again' }).click();
	await page.getByText("It couldn't be copied. Mark the link and copy it yourself.").waitFor();
	assert.equal(await row(page, 'Class 4b').locator('#invite-result').inputValue(), `${HOME}/join#invite=${secret('class')}`);
	// How many may still come in says how it is now.
	await row(page, 'Class 4b').getByRole('button', { name: 'Change…' }).click();
	await row(page, 'Class 4b').getByRole('button', { name: /^How many may still come in/ }).click();
	assert.deepEqual(await page.getByRole('menuitemradio').allInnerTexts(), ['As it is: 22', 'One person', '5 people', '25 people', '100 people', 'No limit', 'Another number…']);
	await picture(page, '06-still-in');
	await page.getByRole('menuitemradio', { name: '5 people', exact: true }).click();
	await row(page, 'Class 4b').getByRole('button', { name: 'Save' }).click();
	await row(page, 'Class 4b').getByText('3 of 8 joined', { exact: false }).waitFor();
	assert.deepEqual(asked.at(-1), ['PATCH', 'class', '', { places: 5 }]);

	// What can't be known is said, and the links stay.
	links = start(); closed = true; unreadable = true;
	await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
	await page.getByText('New accounts are switched off here', { exact: false }).waitFor();
	await page.getByText("A file couldn't be read", { exact: false }).waitFor();
	assert.equal(await page.getByRole('button', { name: 'New invitation' }).count(), 0);
	closed = unreadable = false;

	// Every language fits, on a phone too.
	for (const [name, viewport] of [['wide', { width: 1280, height: 900 }], ['phone', { width: 360, height: 800 }]]) {
		await app.resize(page, viewport);
		for (const code of await app.languages(page)) {
			await app.setLanguage(page, code);
			await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
			await page.locator('.invitation').first().waitFor();
			await noOverflow(page, '.admin-join, .invitation, .invitations');
			const raw = await page.locator('.invitations').innerText();
			assert.doesNotMatch(raw, /invitations\.|\{|NaN|4294967295|Invalid/, `${name} ${code}`);
			await page.locator('.admin-join__invitations').scrollIntoViewIfNeeded();
			if (name === 'phone' || code !== 'en') await picture(page, `07-${name}-${code}`);
		}
	}
	await device.close();

	// "Invite a friend" in the list of rooms: the form first, the same list below.
	const window = await app.device({ viewport: { width: 1280, height: 900 }, deviceScaleFactor });
	await atHome(window);
	const room = await app.tab(window, owner);
	await play(room);
	await room.getByRole('button', { name: 'Invite a friend' }).first().click();
	const dialog = room.getByRole('dialog', { name: 'Invite a friend' });
	await dialog.getByLabel('Who is it for?').waitFor();
	await dialog.locator('.invitation').first().waitFor();
	await picture(room, '08-invite-a-friend');
	await window.close();

	// The owner of a place on this very computer, in the app. In a call everything happens in this window: the page for it would end the call.
	const own = await app.device({ viewport: { width: 1280, height: 900 }, deviceScaleFactor });
	await atHome(own);
	let sharing = 'lan';
	await own.exposeFunction('__app', (name, args) => {
		if (name === 'host_status') return { supported: true, hasCommunity: true, running: true, ready: true, setupRequired: false, localUrl: HOME, sharing, serverId: 'here', communityName: 'Kitchen table', binaryAvailable: true, error: null };
		if (name === 'get_platform') return 'linux';
		if (name !== 'host_invite') return null;
		const made = one('told', { for: args.invitation.for, madeAt: now });
		links = [made, ...links];
		return { id: made.id, token: secret(made.id), expiresAt: made.expiresAt, uses: 1, door: null };
	});
	const place = await app.tab(own, owner);
	await play(place);
	// Only from here on: the page itself was opened as in a browser.
	await place.evaluate((address) => localStorage.setItem('wabi.host.shared.v1', JSON.stringify({ serverId: 'here', address })), HOME);
	await place.evaluate(() => { window.__TAURI_INTERNALS__ = { invoke: (name, args) => window.__app(name, args) }; });
	const inCall = (is) => place.evaluate(async (is) => (await import('/src/lib/callingStateStores.ts')).isInCall.set(is), is);
	const asks = () => place.getByRole('button', { name: 'Invite a friend' }).first().click();
	const here = place.getByRole('dialog', { name: 'Invite a friend' });
	await inCall(true);
	await asks();
	// Low enough that the button lies below the edge. The link stays in sight, also when the list has grown under it.
	await place.setViewportSize({ width: 1280, height: 400 });
	await here.getByLabel('Who is it for?').fill('Lea');
	await here.getByRole('button', { name: 'Make the link' }).click();
	await here.getByText('Ready to send').waitFor();
	await here.locator('li').filter({ hasText: 'Lea' }).waitFor();
	await place.waitForTimeout(500);
	await waitForState(place, () => {
		const heading = document.querySelector('.invitations .ready h4'), { x, y, width, height } = heading.getBoundingClientRect();
		return document.activeElement === heading && document.elementFromPoint(x + width / 2, y + height / 2) === heading;
	});
	await place.setViewportSize({ width: 1280, height: 900 });
	assert.ok(!new URL(place.url()).pathname.startsWith('/host'), 'the call goes on');
	await picture(place, '08-in-a-call');
	await place.keyboard.press('Escape');
	sharing = 'local';
	await asks();
	await here.getByText('your call ends', { exact: false }).waitFor();
	await picture(place, '08-in-a-call-shut');
	await place.keyboard.press('Escape');
	// Without a call the page with the big steps comes, as before.
	await inCall(false);
	await asks();
	await place.waitForURL(/\/host/);
	await own.close();

	// ---------- the friend ----------
	const friends = await app.device({ viewport: { width: 1280, height: 900 }, deviceScaleFactor });
	const ended = async (said, words, name) => {
		const friend = await friends.newPage();
		const questions = [];
		await friend.route(/\/api\/invites\/look$/, (route) => { questions.push(route.request().postDataJSON()); return route.fulfill({ json: said }); });
		await friend.route(/\/api\/setup\/status$/, (route) => route.fulfill({ json: { setupRequired: false } }));
		await friend.route(/\/api\/public\/launch-page$/, (route) => route.fulfill({ json: { brandName: 'Kitchen table' } }));
		await friend.goto(`${PAGE}/join#invite=${secret('friend')}`);
		await friend.getByText(words, { exact: false }).waitFor();
		assert.deepEqual(questions, [{ token: secret('friend') }], 'asked once: it counts as one opening');
		assert.ok(!friend.url().includes(secret('friend')), 'the secret does not stay in the address');
		assert.equal(await friend.locator('#new-name').count(), said.state === 'waiting' ? 1 : 0);
		if (name) await picture(friend, name);
		return friend;
	};
	await ended({ state: 'ran_out', ranOutAt: now - 3 * DAY }, 'This invitation ran out on', '09-friend-ran-out');
	const used = await ended({ state: 'used' }, 'This invitation was used already.', '10-friend-used');
	await used.getByRole('button', { name: 'Sign in' }).waitFor();
	await ended({ state: 'taken_back' }, 'This invitation was taken back.', '11-friend-taken-back');
	await ended({ state: 'closed' }, 'Nobody new gets in here at the moment.');
	await ended({ state: 'unknown' }, "This place doesn't know this invitation.");
	await ended({ state: 'waiting' }, 'Your friends see this name.');
	// An older server, or too many questions: the page goes on.
	const on = await friends.newPage();
	await on.route(/\/api\/invites\/look$/, (route) => route.fulfill({ status: 429, json: { error: 'Too many questions' } }));
	await on.route(/\/api\/setup\/status$/, (route) => route.fulfill({ json: { setupRequired: false } }));
	await on.goto(`${PAGE}/join#invite=${secret('friend')}`);
	await on.locator('#new-name').fill('Mia');
	assert.deepEqual((await on.getByRole('alert').allInnerTexts()).filter(Boolean), []);
	console.log('Invitations: list, form, menu, languages and the friend’s page are right');
} catch (error) {
	await app.failed();
	throw error;
} finally {
	await app.stop();
}
