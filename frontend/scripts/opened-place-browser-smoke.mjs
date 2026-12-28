// Somebody who has not finished the Welcome page starts the app from a notification, a room link or
// another saved server: that place opens and stays, whether the server's answer about Welcome comes
// early or late, and also after the connection was lost. Without such a request Welcome comes as before.
// Nothing here clicks or types before the look: that alone keeps Welcome away and would hide a mistake.
// Real app, an empty server of its own, at desktop and phone size.
// WABI_SMOKE_SCREENSHOTS names a folder for pictures; without it none are kept.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startApp } from './signed-in-page.mjs';
import { personOnline } from './history-pages.mjs';

const app = await startApp(chromium);
const { api, server, address } = app;
const failures = [];
let online;

/** What the middle of the screen shows. */
const shown = (page) => page.evaluate(() => {
	const seen = (selector) => [...document.querySelectorAll(selector)].find((node) => node.checkVisibility({ visibilityProperty: true }) && node.getBoundingClientRect().width > 0);
	if (seen('.owner-setup')) return 'owner set-up';
	if (seen('.server-hub')) return 'welcome';
	if (seen('.main-content main.activity')) return 'activity';
	const chat = seen('.dm-conversation');
	if (chat) return `chat ${chat.innerText.includes('opened_ben') ? 'with ben' : ''}`.trim();
	return seen('.composer__input')?.getAttribute('placeholder') ?? 'nothing yet';
});
async function shows(page, wanted, what) {
	let last;
	for (let tries = 0; tries < 600; tries++) {
		last = await shown(page).catch(() => 'nothing yet');
		if (last.includes(wanted)) return;
		await page.waitForTimeout(100);
	}
	assert.fail(`${what}: wanted "${wanted}", on screen is "${last}"`);
}
async function stays(page, wanted, what) {
	for (let tries = 0; tries < 15; tries++) {
		const now = await shown(page);
		assert.ok(now.includes(wanted), `${what}: wanted "${wanted}", on screen is "${now}"`);
		await page.waitForTimeout(100);
	}
}
/** The connection drops and comes back, as it does on a phone all the time. */
async function reconnect(page) {
	const before = await page.evaluate(async () => {
		const { getSocket } = await import('/src/lib/socketConnection.ts');
		const socket = getSocket(), id = socket.id;
		socket.io.engine.close();
		return id;
	});
	for (let tries = 0; ; tries++) {
		const now = await page.evaluate(async () => { const socket = (await import('/src/lib/socketConnection.ts')).getSocket(); return socket?.connected ? socket.id : null; });
		if (now && now !== before) break;
		assert.ok(tries < 300, 'the connection comes back');
		await page.waitForTimeout(100);
	}
	await page.waitForTimeout(500);
}

try {
	const owner = await api.register('opened_owner'), ana = await api.register('opened_ana'), ben = await api.register('opened_ben');
	const room = async (name) => { const { status, body } = await api('/channels', { token: owner.token, body: { name, channel_type: 'text' } }); assert.ok(status < 300, `${name}: ${status}`); return body.id; };
	const garden = await room('garden');
	online = await personOnline(server.origin, ben, 'opened_ben');
	const made = online.heard('dm-created');
	online.socket.emit('create-dm', { targetUserId: `user-${ana.id}` });
	const dm = (await made).channelId;

	const link = (query) => `${address}/?${new URLSearchParams(query)}`;
	const ways = {
		'a notification for a room': { at: link({ wabiNav: 'channel', channelId: garden }), wanted: 'garden', reconnects: true },
		'a notification for a private chat': { at: link({ wabiNav: 'dm', channelId: dm }), wanted: 'chat with ben' },
		'a link to a message': { at: `${address}/#channel/${garden}/message/msg_none`, wanted: 'garden' },
		'a notification pressed while the app loads': { pressed: { wabiNav: 'channel', channelId: garden }, wanted: 'garden' },
		'a room pressed on another server': { stored: () => ({ 'wabi.pendingChannelNavigation.v1': JSON.stringify({ serverUrl: server.origin, channelId: garden, createdAt: Date.now() }) }), wanted: 'garden' },
		'friend requests of another server': { stored: () => ({ 'wabi.pendingActivityServer': server.origin }), wanted: 'activity' },
		'a notification for a room that is gone': { at: link({ wabiNav: 'channel', channelId: 'ch_gone' }), wanted: 'general', says: 'You cannot open the room this link points to.' }
	};
	for (const [size, viewport] of [['desktop', { width: 1280, height: 900 }], ['phone', { width: 390, height: 844 }]]) {
		for (const [who, person] of [['member', ana], ['owner', owner]]) for (const [way, { at = address, wanted, pressed, stored, says, reconnects }] of Object.entries(ways)) for (const answer of ['late', 'early']) {
			// The owner of a new server is taken to the set-up instead of Welcome; one way tells enough.
			if (who === 'owner' && way !== 'a notification for a room') continue;
			const what = `${size}, ${who}, ${way}, ${answer} answer`;
			const context = await app.device({ viewport, deviceScaleFactor: 1 });
			let page;
			try {
				// An ordinary first visit: Welcome (or the set-up) is offered, and "general" becomes the last room.
				const first = await app.tab(context, person, { shell: false });
				await shows(first, who === 'owner' ? 'owner set-up' : 'welcome', `${what}: the visit before`);
				await first.close();

				let answerNow = () => {};
				const held = answer === 'late' ? new Promise((resolve) => { answerNow = resolve; }) : null;
				await context.route('**/api/server-center/reception', async (route) => { await held; await route.continue().catch(() => {}); });
				await context.addInitScript(({ pressed, stored }) => {
					if (sessionStorage.getItem('asked-once')) return;
					sessionStorage.setItem('asked-once', '1');
					for (const [key, value] of Object.entries(stored ?? {})) sessionStorage.setItem(key, value);
					if (!pressed) return;
					// As soon as the app listens for pressed notifications: long before its rooms are here.
					const listen = navigator.serviceWorker.addEventListener.bind(navigator.serviceWorker);
					navigator.serviceWorker.addEventListener = (name, ...rest) => {
						listen(name, ...rest);
						if (name === 'message') setTimeout(() => navigator.serviceWorker.dispatchEvent(new MessageEvent('message', { data: { type: 'wabi-navigate', payload: pressed } })), 0);
					};
				}, { pressed, stored: stored?.() }); // pressed just now: the app forgets an old one
				page = await app.tab(context, person, { shell: false, at });
				await shows(page, wanted, what);
				if (says) await page.getByText(says).first().waitFor();
				const answered = page.waitForResponse('**/api/server-center/reception').catch(() => null);
				answerNow();
				if (answer === 'late') await answered;
				await stays(page, wanted, `${what}, after the answer`);
				if (reconnects) { await reconnect(page); await stays(page, wanted, `${what}, after a reconnect`); }
				await app.picture(page, `${size}-${who}-${way.replaceAll(' ', '-')}-${answer}`);
				// It was asked for once: the next visit is an ordinary one, and Welcome is offered again.
				await page.goto(address, { waitUntil: 'load' });
				await shows(page, who === 'owner' ? 'owner set-up' : 'welcome', `${what}: the visit after`);
				console.log(`ok    ${what}`);
			} catch (error) {
				failures.push(what);
				console.log(`FAIL  ${what}\n      ${String(error.message).split('\n')[0]}`);
				if (page) await app.picture(page, `failed-${failures.length}`).catch(() => {});
			}
			await context.close();
		}
	}
	assert.deepEqual(failures, [], 'every asked-for place opens and stays');
	console.log('Opened place browser smoke passed');
} finally {
	online?.socket.close();
	await app.stop();
}
