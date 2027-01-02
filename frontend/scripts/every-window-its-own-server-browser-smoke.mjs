// GOOD TEST. Two windows of one browser, each on a server of its own. Every window stays on its server,
// also after a break and a reload, and a new one starts where they last were.
import { waitForState } from './office-state-wait.mjs';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { emptyServer } from './disposable-server.mjs';
import { apiOf, startApp } from './signed-in-page.mjs';
import { openSettings, runInPage, skipOwnerSetup, waitForAppShell } from './smoke-shell.mjs';

const other = await emptyServer();
const app = await startApp(chromium);
const places = [
	{ name: 'Harbour', server: app.server, api: app.api, account: 'mira', room: 'boats' },
	{ name: 'Attic', server: other, api: apiOf(other.origin), account: 'robin', room: 'boxes' }
];
const [harbour, attic] = places;
const NEW_PASSWORD = 'Another-fixture-only-4100!';
let failures = 0;

try {
	for (const place of places) {
		place.origin = place.server.origin;
		place.owner = await place.api.register(place.account);
		const { body } = await place.api('/channels', { token: place.owner.token, body: { name: place.room, channel_type: 'text' } });
		place.roomId = body.id;
		await place.api('/server-center/reception/owner-setup/done', { token: place.owner.token });
	}
	assert.deepEqual([harbour.roomId, harbour.owner.id], [attic.roomId, attic.owner.id], 'the same numbers on both servers');

	/** "Stay signed in" on both servers, as every window of a browser finds it. New windows start on `start`. */
	const signedInOn = (context, start) => context.addInitScript(({ places, start }) => {
		if (location.protocol === 'about:' || localStorage.getItem('fixture-seeded')) return;
		localStorage.setItem('fixture-seeded', '1');
		localStorage.setItem('wabi_has_logged_in', 'true');
		localStorage.setItem('notificationsEnabled', 'false');
		for (const { origin, owner } of places) {
			const scope = encodeURIComponent(origin);
			localStorage.setItem(`wabi_persisted_auth_token:${scope}`, owner.token);
			localStorage.setItem(`wabi_persisted_refresh_token:${scope}`, owner.refresh);
			localStorage.setItem(`wabi_username:${scope}`, owner.name);
			localStorage.setItem(`wabi_db_user_id:${scope}`, String(owner.id));
		}
		localStorage.setItem('wabi.serverUrl', start);
		localStorage.setItem('wabi.serverUrlRemember', 'true');
		localStorage.setItem('wabi.serverUrlCachedAt', String(Date.now()));
	}, { places: places.map(({ origin, owner }) => ({ origin, owner })), start: start.origin });
	const context = await app.device({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1 });
	await signedInOn(context, harbour);

	/** What a window sent to the server it is not on, apart from questions it may ask with that server's own key. */
	const strays = [], foreignKeys = [];
	const homes = new Map();
	async function windowOn(place) {
		const page = await context.newPage();
		page.setDefaultTimeout(20_000);
		page.setDefaultNavigationTimeout(90_000);
		homes.set(page, place);
		page.on('request', (request) => {
			const home = homes.get(page), away = places.find((one) => one !== home);
			if (!request.url().startsWith(away.origin)) return;
			const key = request.headers().authorization;
			const said = `${home.name}'s window: ${request.method()} ${request.url().replace(away.origin, away.name)}`;
			const question = ['GET', 'OPTIONS', 'HEAD'].includes(request.method()) || request.url().endsWith('/api/following/poll');
			if (!question || request.url().includes('/socket.io/')) strays.push(said);
			// A window may look something up on another saved server, with that server's own key.
			else if (key) foreignKeys.push(fetch(`${away.origin}/api/user/me`, { headers: { Authorization: key } }).then((answer) => { if (answer.status !== 200) strays.push(`${said} with a key of ${home.name}`); }));
		});
		await page.goto(app.address);
		await waitForAppShell(page, { timeout: 90_000 });
		await skipOwnerSetup(page);
		await sees(page, place);
		return page;
	}
	const roomRow = (page, place) => page.getByRole('button', { name: new RegExp(`\\b${place.room}\\b`) }).first();
	const sees = (page, place) => roomRow(page, place).waitFor({ timeout: 60_000 });
	const box = (page) => page.locator('.chat-container .composer__input');
	const row = (page, text) => page.locator('.chat-container .message').filter({ hasText: text });
	async function write(page, place, text) {
		await roomRow(page, place).click();
		await box(page).fill(text);
		await box(page).press('Enter');
		await row(page, text).waitFor();
	}
	const online = (page) => waitForState(page, async () => (await import('/src/lib/socketConnection.ts')).getSocket()?.connected === true, null, { timeout: 60_000 });
	const lineOf = (place) => new RegExp(`^${place.origin.replaceAll('.', '\\.')}/socket\\.io/`);
	/** The line of this window breaks and stays away until `mend`. */
	async function cut(page, place) {
		const refuse = (route) => route.abort('connectionrefused').catch(() => {});
		await page.route(lineOf(place), refuse);
		await page.evaluate(async () => (await import('/src/lib/socketConnection.ts')).getSocket().io.engine.close());
		await waitForState(page, async () => (await import('/src/lib/socketConnection.ts')).getSocket()?.connected !== true);
		return () => page.unroute(lineOf(place), refuse);
	}
	const times = async (place, text) => (await place.api(`/messages/${place.roomId}`, { token: place.token ?? place.owner.token, method: 'GET' }))
		.body.messages.filter((one) => one.content === text).length;
	async function until(what, when, limit = 45_000) {
		for (const end = Date.now() + limit; Date.now() < end; await new Promise((resolve) => setTimeout(resolve, 200))) if (await when()) return;
		assert.fail(`${what} never happened`);
	}
	const policies = (place) => readFile(join(place.server.data, 'admin_policies.json'), 'utf8').catch(() => '');
	const step = async (name, run) => {
		try {
			await run();
			await Promise.all(foreignKeys.splice(0));
			assert.deepEqual(strays.splice(0), [], 'nothing went to the other server');
			console.log(`ok    ${name}`);
		} catch (error) {
			failures += 1;
			console.log(`FAIL  ${name}\n      ${String(error.stack ?? error).split('\n').slice(0, 14).join('\n      ')}`);
			await first.screenshot({ path: `test-results/${failures}-first.png` }).catch(() => {});
			await second.screenshot({ path: `test-results/${failures}-second.png` }).catch(() => {});
			strays.length = 0;
			for (const page of [first, second]) await page.unrouteAll({ behavior: 'ignoreErrors' });
		}
	};

	const serverOf = (page) => page.evaluate(async () => (await import('/src/lib/serverUrl.ts')).getServerUrl());
	/** Every page this window opens has a picture that never arrives, so none of them finishes loading. Returns how many it opened. */
	async function onABadLine(page) {
		let pages = 0;
		page.setDefaultTimeout(20_000);
		page.on('request', (request) => { if (request.isNavigationRequest() && request.frame() === page.mainFrame()) pages += 1; });
		await page.route('**/never-arrives.png', () => {});
		await page.addInitScript(() => document.addEventListener('DOMContentLoaded', () => document.body.append(Object.assign(new Image(), { src: '/never-arrives.png', width: 1, height: 1 }))));
		return () => pages;
	}

	const first = await windowOn(harbour);
	const second = await windowOn(harbour);
	await runInPage(first, async (places) => {
		const { recordSuccessfulServerConnection, renameLocalSavedServer } = await import('/src/lib/savedServers.ts');
		for (const { origin, name } of places) { recordSuccessfulServerConnection({ url: origin }); renameLocalSavedServer(origin, name); }
	}, places.map(({ origin, name }) => ({ origin, name })));
	strays.length = 0;

	await step('one window goes to another server and the other one stays', async () => {
		await second.reload();
		await sees(second, harbour);
		homes.set(second, attic);
		const loaded = second.waitForEvent('load', { timeout: 90_000 });
		await second.locator('.server-pill[aria-label^="Attic"]').click();
		await loaded;
		await waitForAppShell(second, { timeout: 90_000 });
		await skipOwnerSetup(second);
		await sees(second, attic);
		await online(second);
		await sees(first, harbour);
		assert.equal(await first.evaluate(async () => (await import('/src/lib/serverUrl.ts')).getServerUrl()), harbour.origin);
	});

	await step('a message written without a connection waits for its own server, and the window comes back to it', async () => {
		const mend = await cut(first, harbour);
		await write(first, harbour, 'the ferry is late');
		await first.waitForTimeout(1500);
		await second.reload();
		await sees(second, attic);
		await online(second);
		await second.waitForTimeout(1500);
		assert.equal(await times(attic, 'the ferry is late'), 0, 'it is not in the other server’s room');
		await mend();
		await until('the message reaching its own server', async () => await times(harbour, 'the ferry is late') === 1);
		assert.equal(await times(attic, 'the ferry is late'), 0);
		await online(first);
	});

	await step('what waits for one server does not go out over a line to the other', async () => {
		const mend = await cut(second, attic);
		await write(second, attic, 'the roof leaks');
		await second.waitForTimeout(1500);
		// The other window sends what waits, as after a break.
		await runInPage(first, async () => (await import('/src/lib/wabidb/drain.ts')).drainOutboundQueue());
		await first.waitForTimeout(1500);
		assert.equal(await times(harbour, 'the roof leaks'), 0, 'it is not in the other server’s room');
		await mend();
		await until('the message reaching its own server', async () => await times(attic, 'the roof leaks') === 1);
		assert.equal(await times(harbour, 'the roof leaks'), 0);
	});

	await step('whoever answers "Leave this page?" with stay is where they were, with their panel and for new windows', async () => {
		const people = second.locator('.w-panel').filter({ hasText: 'People' });
		await people.getByRole('button', { name: 'Float over the page', exact: true }).first().click();
		const [panel] = await Promise.all([second.waitForEvent('popup'), second.locator('.float').getByRole('button', { name: /own window|window of its own/i }).first().click()]);
		await panel.getByText(attic.account).first().waitFor({ timeout: 60_000 });
		await second.evaluate(() => { window.unsaved = (event) => event.preventDefault(); addEventListener('beforeunload', window.unsaved); });
		const [question] = await Promise.all([
			second.waitForEvent('dialog').then(async (dialog) => { await dialog.dismiss(); return dialog.type(); }),
			second.locator('.server-pill[aria-label^="Harbour"]').click()
		]);
		assert.equal(question, 'beforeunload');
		await second.waitForTimeout(1500);
		assert.equal(await panel.evaluate(async () => { let ended; (await import('/src/lib/detachedSession.ts')).detachedEnded.subscribe((why) => { ended = why; })(); return ended; }), null, 'the panel goes on');
		const third = await windowOn(attic);
		await third.close();
		await write(second, attic, 'I stay up here');
		await until('the message reaching its own server', async () => await times(attic, 'I stay up here') === 1);
		await second.evaluate(() => removeEventListener('beforeunload', window.unsaved));
		await panel.close();
		await second.reload();
		await sees(second, attic);
		await online(second);
	});

	await step('a click back before the other server’s page is there brings somebody back', async () => {
		const held = [];
		const hold = (route) => new Promise((go) => held.push(go)).then(() => route.continue()).catch(() => {});
		const page = (url) => url.origin === new URL(app.address).origin && url.pathname === '/';
		await second.route(page, hold);
		// The page clicks by itself: Playwright would wait for the load that is held back.
		await second.evaluate(() => ['Harbour', 'Attic'].forEach((name, index) => setTimeout(() => document.querySelector(`.server-pill[aria-label^="${name}"]`).click(), index * 3000)));
		await until('the way back being asked for', () => held.length === 2, 15_000);
		await second.unroute(page, hold);
		const loaded = second.waitForEvent('load', { timeout: 90_000 });
		for (const go of held) go();
		await loaded;
		await waitForAppShell(second, { timeout: 90_000 });
		await sees(second, attic);
		await online(second);
		assert.equal(await second.evaluate(async () => (await import('/src/lib/serverUrl.ts')).getServerUrl()), attic.origin);
	});

	await step('a switch counts while a picture of the page never arrives', async () => {
		const page = await context.newPage();
		await onABadLine(page);
		await page.goto(app.address, { waitUntil: 'commit' });
		await sees(page, attic);
		for (const place of places) {
			await page.locator(`.server-pill[aria-label^="${place.name}"]`).click({ noWaitAfter: true });
			await sees(page, place);
			assert.equal(await page.evaluate(() => document.readyState), 'interactive', 'the page never finished loading');
			assert.equal(await serverOf(page), place.origin);
		}
		await page.close();
	});

	await step('a copied link opens on its own server after one more load, also while a picture never arrives', async () => {
		const { body: forum } = await harbour.api('/channels', { token: harbour.owner.token, body: { name: 'logbook', channel_type: 'forum' } });
		const { status, body: thread } = await harbour.api(`/forum/${forum.id}/threads`, { token: harbour.owner.token, body: { title: 'Low tide at noon', body: 'Mind the rocks.', tags: [] } });
		assert.ok(status < 300, `the post was made: ${status}`);
		const visitor = await app.device({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1 });
		await signedInOn(visitor, attic);
		// The page as its own server hands it out, with this code.
		await visitor.route((url) => url.origin === harbour.origin && !/^\/(api|socket\.io|uploads)\//.test(url.pathname) && !url.pathname.endsWith('never-arrives.png'), async (route) => {
			const url = new URL(route.request().url());
			await route.fulfill({ response: await route.fetch({ url: app.address + url.pathname + url.search }) }).catch(() => {});
		});
		const page = await visitor.newPage();
		const pages = await onABadLine(page);
		await page.goto(`${harbour.origin}/c/${forum.id}?ref=${encodeURIComponent(`forum_post:${thread.id}`)}`, { waitUntil: 'commit' });
		await page.getByText('Mind the rocks.').first().waitFor({ timeout: 90_000 });
		assert.equal(await page.evaluate(() => document.readyState), 'interactive', 'the page never finished loading');
		assert.deepEqual([await serverOf(page), pages()], [harbour.origin, 2]);
		await visitor.close();
	});

	await step('a setting is saved on the server it was made for', async () => {
		const before = await Promise.all(places.map(policies));
		await runInPage(first, async () => (await import('/src/lib/adminNavigationState.ts')).openAdminSection('storage'));
		try {
			await first.locator('.policy-switch[data-setting]').filter({ hasText: 'fingerprint' }).getByRole('switch').click();
			const changed = async () => (await Promise.all(places.map(policies))).map((now, index) => now !== before[index]);
			await until('the setting being saved', async () => (await changed()).includes(true), 15_000);
			assert.deepEqual(await changed(), [true, false], 'saved on its own server, not on the other');
		} finally {
			await first.getByRole('button', { name: 'Back to workspace' }).click();
		}
	});

	await step('a new password goes to the server whose settings are open', async () => {
		const settings = await openSettings(first, 'Profile', { part: 'Account' });
		await settings.locator('#profile-current-password').fill(app.password);
		await settings.getByRole('button', { name: 'Continue', exact: true }).click();
		await settings.locator('#profile-new-password').fill(NEW_PASSWORD);
		await settings.locator('#profile-confirm-password').fill(NEW_PASSWORD);
		await settings.getByRole('button', { name: 'Change password', exact: true }).click();
		await settings.locator('.w-profile__password-form :is([role=status], [role=alert])').waitFor();
		const works = async (place, password) => (await place.api('/auth/login', { body: { username: place.account, password } })).status === 200;
		assert.deepEqual([await works(attic, app.password), await works(harbour, NEW_PASSWORD)], [true, true]);
		harbour.token = (await harbour.api.signIn(harbour.account, NEW_PASSWORD)).token;
		await first.keyboard.press('Escape');
	});

	await step('a window comes back to its server after a break and after a reload', async () => {
		await (await cut(first, harbour))();
		await online(first);
		await write(first, harbour, 'here again');
		await until('the message being delivered', async () => await times(harbour, 'here again') === 1);
		await first.reload();
		await sees(first, harbour);
		await second.reload();
		await sees(second, attic);
	});

	await step('the last words of a channel followed on the other server are here, without what they hide', async () => {
		const { status } = await attic.api('/messages', { token: attic.owner.token, body: { channel_id: attic.roomId, content: 'The key is ||under the mat||' } });
		assert.ok(status < 300, `the message was written: ${status}`);
		const follow = (on) => runInPage(first, async ({ origin, roomId, on }) => {
			const { followChannel, unfollowChannel } = await import('/src/lib/following.ts');
			(on ? followChannel : unfollowChannel)(roomId, origin);
		}, { origin: attic.origin, roomId: attic.roomId, on });
		await follow(true);
		await first.reload();
		await sees(first, harbour);
		const words = () => first.evaluate(async () => {
			let all = [];
			(await import('/src/lib/followingSnapshots.ts')).followedChannelSnapshots.subscribe((now) => { all = now; })();
			return all.flatMap(({ previewMessages }) => previewMessages.map(({ text }) => text));
		});
		await until('the words arriving', async () => (await words()).length > 0);
		assert.deepEqual(await words(), ['The key is •••']);
		await follow(false);
	});

	await step('an unread number on another server\'s picture goes up', async () => {
		const follow = (on) => runInPage(first, async ({ origin, roomId, on }) => {
			const { followChannel, unfollowChannel } = await import('/src/lib/following.ts');
			(on ? followChannel : unfollowChannel)(roomId, origin);
		}, { origin: attic.origin, roomId: attic.roomId, on });
		await follow(true);
		await first.reload();
		await sees(first, harbour);
		const pill = first.locator('.server-pill[aria-label^="Attic"]');
		await pill.waitFor();
		// The first poll only takes the last words; a later one counts what is new.
		await until('the followed channel on Attic', async () => first.evaluate(async ({ origin, roomId }) => {
			let all = [];
			(await import('/src/lib/followingSnapshots.ts')).followedChannelSnapshots.subscribe((now) => { all = now; })();
			return all.some((one) => one.serverUrl === origin && one.channelId === roomId && one.lastMessageId);
		}, { origin: attic.origin, roomId: attic.roomId }), 90_000);
		const before = await pill.getAttribute('aria-label');
		// The window is signed in on Attic as its owner: a message of that owner would not count as unread.
		const peer = await attic.api.register('boxes_friend');
		assert.equal((await attic.api(`/channels/${attic.roomId}/join`, { token: peer.token, body: {} })).status, 200);
		const { status } = await attic.api('/messages', { token: peer.token, body: { channel_id: attic.roomId, content: 'unread on the other server' } });
		assert.ok(status < 300, `the message was written: ${status}`);
		// Followed channels on another server are asked about every 45 seconds.
		await until('the unread number on Attic', async () => {
			const label = await pill.getAttribute('aria-label');
			return Boolean(label && /unread/.test(label) && label !== before);
		}, 90_000);
		await follow(false);
	});

	await step('a new window starts where somebody last was', async () => {
		const third = await windowOn(attic);
		await third.close();
	});

	await step('signing out ends only the sign-in of the server on the screen', async () => {
		await first.keyboard.press('Control+Shift+O');
		await first.locator('.login-auth-panel').waitFor();
		await until('the sign-in ending', async () => !(await first.evaluate((key) => localStorage.getItem(key), `wabi_persisted_auth_token:${encodeURIComponent(harbour.origin)}`)));
		await second.reload();
		await sees(second, attic);
		await online(second);
	});
	assert.equal(failures, 0, `${failures} of the checks above failed`);
	console.log('Two windows, two servers: nothing of one reached the other.');
} finally {
	await app.stop();
	await other.stop();
}
