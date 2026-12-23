// Reading back in a community room, in the real app against an empty server of its own: page by page
// to the first message and forward again, without a jump, a gap or a message shown twice; what happens
// to messages meanwhile; a page that fails; jumps to an old message; and changing rooms while a page
// is on its way. At desktop and phone width.
// WABI_SMOKE_SCREENSHOTS names a folder for pictures; without it none are kept.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { io } from 'socket.io-client';
import { startApp } from './signed-in-page.mjs';
import { waitForState } from './office-state-wait.mjs';

const COUNT = 420;
const app = await startApp(chromium);
let peer;

/** The rows drawn: id, words, and where they stand. */
const rows = (page) => page.evaluate(() => {
	const box = document.querySelector('.messages');
	const top = box.getBoundingClientRect().top;
	return [...box.querySelectorAll('[data-message-id]')].map((row) => ({ id: row.dataset.messageId, top: row.getBoundingClientRect().top - top, words: row.innerText }));
});
const inView = async (page) => {
	const height = await page.evaluate(() => document.querySelector('.messages').clientHeight);
	return (await rows(page)).filter((row) => row.top >= 0 && row.top < height);
};
const store = (page, name, room) => page.evaluate(async ({ name, room }) => {
	const all = { ...(await import('/src/lib/messagePagination.ts')), ...(await import('/src/lib/messageStore.ts')) };
	let value; all[name].subscribe((state) => { value = state[room]; })();
	return value === undefined ? null : value;
}, { name, room });
const loaded = (page, room) => waitForState(page, async (room) => {
	const { channelHistoryLoading } = await import('/src/lib/messagePagination.ts');
	let busy; channelHistoryLoading.subscribe((state) => { busy = state[room]; })();
	return !busy;
}, room);
const scrollBy = (page, by) => page.evaluate((by) => new Promise((done) => {
	document.querySelector('.messages').scrollTop += by;
	requestAnimationFrame(() => requestAnimationFrame(() => done()));
}), by);
/** Hold back, refuse or let through what the page asks for. */
const pages = (page, how) => page.evaluate(async (how) => {
	const { getSocket } = await import('/src/lib/socketConnection.ts');
	const socket = getSocket();
	const gate = (window.__gate ??= { how: 'pass', held: [], real: socket.emit });
	gate.how = how;
	socket.emit = function (event, request, ...rest) {
		if (event !== 'load-history' || gate.how === 'pass') return gate.real.call(this, event, request, ...rest);
		if (gate.how === 'hold') gate.held.push(() => gate.real.call(this, event, request, ...rest));
		else setTimeout(() => socket.listeners('history-error').forEach((hear) => hear({ channelId: request.channelId, requestId: request.requestId, code: 'failed', error: 'made up' })), 50);
		return this;
	};
	if (how === 'pass') for (const go of gate.held.splice(0)) go();
}, how);

try {
	const { api } = app;
	const owner = await api.register('history_owner');
	const other = await api.register('history_peer');
	const make = async (name) => {
		const { status, body } = await api('/channels', { token: owner.token, body: { name, channel_type: 'text' } });
		assert.equal(status, 200, JSON.stringify(body));
		assert.equal((await api(`/channels/${body.id}/join`, { token: other.token })).status, 200);
		return body.id;
	};
	const long = await make('long');
	const short = await make('short');
	peer = io(app.server.origin, { transports: ['websocket'], auth: { token: other.token } });
	await new Promise((resolve, reject) => { peer.once('connect', resolve); peer.once('connect_error', reject); });
	peer.emit('join', 'history_peer');
	let sent = 0;
	/** Over the live connection: hundreds of requests in a row would meet the server's request limit. */
	const say = (room, text, more = {}) => new Promise((resolve, reject) => {
		const clientMessageId = `peer-${++sent}`;
		const answered = (event, take) => {
			const hear = (answer) => { if (answer.clientMessageId === clientMessageId) { peer.off(event, hear); take(answer); } };
			peer.on(event, hear);
		};
		answered('message-accepted', (answer) => resolve(answer.messageId));
		answered('message-error', (answer) => reject(new Error(answer.error)));
		peer.emit('message', { channelId: room, text, type: 'text', clientMessageId, ...more });
	});
	const said = [];
	for (let n = 0; n < COUNT; n++) said.push(await say(long, n % 40 === 15 ? `line ${n}\n${'one of very many lines\n'.repeat(40)}` : n % 7 ? `line ${n}` : `line ${n}\n${'a longer one '.repeat(n % 5 * 6)}`));
	await say(short, 'the only one here');
	peer.emit('join-channel', long);
	await new Promise((resolve) => peer.once('channel-messages', resolve));
	const boss = io(app.server.origin, { transports: ['websocket'], auth: { token: owner.token } });
	await new Promise((resolve) => boss.once('connect', resolve));
	boss.emit('join', 'history_owner');
	const pin = async (id) => { boss.emit('toggle-pin-message', { channelId: long, messageId: id }); await new Promise((resolve) => peer.once('message-pinned', resolve)); };

	for (const [name, viewport] of [['desktop', { width: 1280, height: 860 }], ['phone', { width: 390, height: 780 }]]) {
		const context = await app.device({ viewport, deviceScaleFactor: process.env.WABI_SMOKE_SCREENSHOTS ? 2 : 1, ...(name === 'phone' ? { hasTouch: true, isMobile: true } : {}) });
		const page = await app.tab(context, owner);
		const errors = [];
		page.on('pageerror', (error) => errors.push(error.message));
		const go = (room) => page.evaluate(async (room) => (await import('/src/lib/channelNavigation.ts')).openChannel(room), room);
		const words = (text) => page.locator('.messages').getByText(text, { exact: true }).first().waitFor();
		const toast = (text) => page.getByText(text).first().waitFor();
		const everyRowOnce = async (what) => {
			const drawn = (await rows(page)).map((row) => row.id);
			assert.equal(new Set(drawn).size, drawn.length, `${what}: nothing twice`);
			const known = drawn.filter((id) => said.includes(id));
			const from = said.indexOf(known[0]);
			assert.deepEqual(known, said.slice(from, from + known.length), `${what}: in order and without a hole`);
			return drawn;
		};

		await go(short);
		await words('the only one here');
		await go(long);
		await words(said.length === COUNT ? `line ${COUNT - 1}` : 'last for now');
		assert.equal((await rows(page)).length >= 50, true);

		// 1. A page comes in above while somebody reads: nothing under their eyes moves.
		await pages(page, 'hold');
		await page.evaluate(() => { const box = document.querySelector('.messages'); box.scrollTop = 500; });
		await page.locator('.load-more-btn[aria-busy="true"]').waitFor();
		assert.equal(await page.locator('.load-more-btn').innerText(), 'Loading…');
		await app.picture(page, `${name}-loading`);
		await scrollBy(page, -40);
		const before = await inView(page);
		const count = (await rows(page)).length;
		await pages(page, 'pass');
		await page.waitForFunction((count) => document.querySelectorAll('.messages [data-message-id]').length > count, count);
		await page.waitForTimeout(200);
		const after = new Map((await rows(page)).map((row) => [row.id, row.top]));
		for (const row of before) assert.ok(Math.abs(after.get(row.id) - row.top) <= 2, `${name}: ${row.words.slice(0, 20)} moved from ${row.top} to ${after.get(row.id)}`);
		await everyRowOnce(`${name}, one page back`);

		// 2. On to the beginning, by keyboard. The room says when it is there, and holds only a part.
		await loaded(page, long);
		for (let step = 0; step < 30 && await page.locator('.load-more-btn').count(); step++) {
			await loaded(page, long);
			const button = page.locator('.load-more-btn');
			if (!await button.count()) break;
			// The focus stays on the button from one page to the next.
			if (!step) await button.focus();
			await page.keyboard.press('Enter');
			await page.waitForTimeout(60);
		}
		await loaded(page, long);
		await page.locator('.stream-start').getByText('long').first().waitFor();
		assert.equal(await page.locator('.ml-stream > [role="status"]').innerText(), 'Beginning of conversation');
		assert.ok(await page.evaluate(() => document.querySelector('.stream-start').contains(document.activeElement)), 'the focus went on to the beginning');
		await page.evaluate(() => { document.querySelector('.messages').scrollTop = 0; });
		let drawn = await everyRowOnce(`${name}, at the beginning`);
		assert.equal(drawn[0], said[0]);
		assert.ok(drawn.length <= 320, `${drawn.length} rows are held`);
		assert.ok((await store(page, 'channelMessages', long)).length <= 320);
		await app.picture(page, `${name}-beginning`);

		// 3. Meanwhile: a new message is counted, not put below the old ones; changes reach old rows.
		const view = await inView(page);
		said.push(await say(long, 'last for now'));
		await waitForState(page, async (room) => {
			const { channelMissedMessages } = await import('/src/lib/messagePagination.ts');
			let missed; channelMissedMessages.subscribe((state) => { missed = state[room]; })();
			return missed === 1;
		}, long);
		assert.ok(!(await rows(page)).some((row) => row.id === said.at(-1)));
		if (name === 'desktop') assert.match(await page.locator('.stream-jump__btn').innerText(), /1 new/);
		peer.emit('edit-message', { channelId: long, messageId: said[3], newText: `edited on ${name}` });
		await words(`edited on ${name}`);
		peer.emit('add-emoji-reaction', { channelId: long, messageId: said[2], emojiId: '👍' });
		await waitForState(page, async ({ room, id }) => {
			const { channelMessages } = await import('/src/lib/messageStore.ts');
			let row; channelMessages.subscribe((all) => { row = all[room].find((message) => message.id === id); })();
			return Boolean(row?.reactions?.['👍']);
		}, { room: long, id: said[2] });
		peer.emit('delete-message', { channelId: long, messageId: said[5] });
		await page.locator(`[data-message-id="${said[5]}"]`).waitFor({ state: 'detached' });
		const deleted = said.splice(5, 1)[0];
		assert.ok(Math.abs((await rows(page)).find((row) => row.id === view[0].id).top - view[0].top) <= 2, 'and none of it moves the page');

		// 4. Down again to the latest message, meeting every message once.
		const met = new Set(drawn);
		for (let step = 0; step < 200 && !met.has(said.at(-1)); step++) {
			await scrollBy(page, 700);
			await loaded(page, long);
			for (const id of await everyRowOnce(`${name}, on the way down`)) met.add(id);
		}
		assert.deepEqual(said.filter((id) => !met.has(id)), [], 'every message was met');
		assert.equal(await store(page, 'channelHasNewerHistory', long) ?? false, false);
		await page.evaluate(() => { const box = document.querySelector('.messages'); box.scrollTop = box.scrollHeight; });
		await page.waitForTimeout(100);
		said.push(await say(long, `live on ${name}`));
		await words(`live on ${name}`);
		await page.waitForFunction(() => { const box = document.querySelector('.messages'); return box.scrollHeight - box.scrollTop - box.clientHeight < 5; });

		// 5. A page that fails says so, and "Try again" loads it.
		await go(short);
		await words('the only one here');
		await go(long);
		await words(`live on ${name}`);
		await page.waitForTimeout(400);
		await pages(page, 'fail');
		await page.evaluate(() => { document.querySelector('.messages').scrollTop = 300; });
		await page.getByText('Older messages did not load.').waitFor();
		await app.picture(page, `${name}-failed`);
		await pages(page, 'pass');
		const had = (await rows(page)).length;
		await page.getByRole('button', { name: 'Try again' }).click();
		await page.waitForFunction((had) => document.querySelectorAll('.messages [data-message-id]').length > had, had);
		assert.equal(await page.getByText('Older messages did not load.').count(), 0);

		// 6. Changing rooms while a page is on its way: it does not land in the other room.
		await loaded(page, long);
		await pages(page, 'hold');
		await page.evaluate(() => { document.querySelector('.messages').scrollTop = 300; });
		await page.locator('.load-more-btn[aria-busy="true"]').waitFor();
		await go(short);
		await words('the only one here');
		await pages(page, 'pass');
		await page.waitForTimeout(500);
		assert.equal((await store(page, 'channelMessages', short)).length, 1);
		assert.equal((await rows(page)).length, 1);

		// 7. Jumps: a link, a pinned message, a quoted one, a search result, and one that is gone.
		const standsAt = async (id, what) => {
			await page.locator(`.messages [data-message-id="${id}"]`).waitFor();
			await waitForState(page, (id) => {
				const box = document.querySelector('.messages').getBoundingClientRect();
				const row = document.querySelector(`.messages [data-message-id="${id}"]`)?.getBoundingClientRect();
				return Boolean(row) && row.top >= box.top - 2 && row.top < box.bottom;
			}, id);
			await page.waitForTimeout(700);
			assert.ok((await inView(page)).some((row) => row.id === id), `${what} stays on screen`);
			await everyRowOnce(what);
		};
		const follow = (id, room = long) => page.evaluate(({ room, id }) => { location.hash = `#channel/${room}/message/${id}`; }, { room, id });
		await follow(said[40]);
		await standsAt(said[40], 'the message of a link');
		assert.equal(await page.evaluate(() => location.hash), '');
		await app.picture(page, `${name}-jump`);
		await follow(deleted);
		await toast('That message is no longer here.');
		await standsAt(said[40], 'the place before a jump that failed');
		await follow('any', 'ch_nowhere');
		await toast('You cannot open the room this link points to.');

		await pin(said[60]);
		await go(short);
		await words('the only one here');
		await go(long);
		await words(`live on ${name}`);
		await page.evaluate(async (room) => (await import('/src/lib/channelPins.ts')).loadPins(room), long);
		await page.locator('.pins').waitFor();
		await page.evaluate(() => { const box = document.querySelector('.messages'); box.scrollTop = box.scrollHeight; });
		const pinButton = page.locator('.stage-a__pins, [aria-controls][aria-haspopup="dialog"]').filter({ has: page.locator('.w-count') }).first();
		if (await pinButton.count() && await pinButton.isVisible()) {
			await pinButton.click();
			await page.locator('.stage-pop__jump').first().click();
		} else await page.evaluate(async ({ room, id }) => (await import('/src/lib/messageLinks.ts')).openMessage(room, id), { room: long, id: said[60] });
		await standsAt(said[60], 'the pinned message');
		// While one room gives way to the next, what leaves can stand behind the new rows for a moment.
		await page.evaluate(async ({ room, id }) => {
			const box = document.querySelector('.messages');
			const live = box.querySelector(':scope > .messages-pane');
			const leaving = live.cloneNode(true);
			leaving.inert = true;
			// It holds fewer rows, so the same message stands elsewhere in it.
			[...leaving.querySelectorAll('[data-message-id]')].slice(0, 30).forEach((row) => row.remove());
			leaving.style.cssText = 'position: absolute; inset: 0 0 auto; opacity: 0;';
			live.after(leaving);
			(await import('/src/lib/messageLinks.ts')).openMessage(room, id);
			await new Promise((done) => setTimeout(done, 300));
			leaving.remove();
		}, { room: long, id: said[45] });
		await standsAt(said[45], 'a message jumped to while the room before still leaves');
		await pin(said[60]);

		said.push(await say(long, `about line 80, ${name}`, { replyTo: said[80] }));
		await page.evaluate(async (room) => (await import('/src/lib/messagePagination.ts')).loadLatestHistory(room), long);
		await words(`about line 80, ${name}`);
		await page.locator(`[data-message-id="${said.at(-1)}"] .reply-preview`).click();
		await standsAt(said[80], 'the quoted message');

		await page.evaluate(async (room) => (await import('/src/lib/messagePagination.ts')).loadLatestHistory(room), long);
		await words(`about line 80, ${name}`);
		await page.evaluate(async () => (await import('/src/lib/components/chat/ChatHeader.svelte')).setChatSearchQuery('line 123'));
		await page.waitForTimeout(100);
		await page.evaluate(async () => {
			const { chatStageInfo } = await import('/src/lib/components/chat/ChatHeader.svelte');
			let info; chatStageInfo.subscribe((now) => { info = now; })();
			info.onToggleFullHistory();
		});
		const result = page.locator('.messages').getByRole('button', { name: /Show in conversation/ });
		await result.first().waitFor();
		await waitForState(page, async () => {
			const { chatStageInfo } = await import('/src/lib/components/chat/ChatHeader.svelte');
			let info; chatStageInfo.subscribe((now) => { info = now; })();
			return !info.fullHistoryRunning;
		});
		assert.equal(await result.count(), 1);
		await app.picture(page, `${name}-search`);
		await result.click();
		const wanted = await page.evaluate(() => document.activeElement?.dataset?.messageId ?? '');
		await standsAt(said[122], `the search result (focus on ${wanted})`);
		assert.ok((await rows(page)).length <= 320, 'what the search gathered is let go');

		// 8. The connection drops while somebody reads far back: they keep their place, and what
		//    changed meanwhile is there.
		const place = (await inView(page))[1];
		await page.evaluate(async () => (await import('/src/lib/socketConnection.ts')).getSocket().io.engine.close());
		peer.emit('edit-message', { channelId: long, messageId: said[124], newText: `changed away, ${name}` });
		await words(`changed away, ${name}`);
		await page.waitForTimeout(500);
		const now = (await rows(page)).find((row) => row.id === place.id);
		assert.ok(now && Math.abs(now.top - place.top) <= 2, `${name}: the place is kept over a reconnect (${place.top}, ${now?.top})`);

		// 9. Writing from far back goes to the end, where the new message stands.
		await page.locator('.composer__field textarea').fill(`written from far back, ${name}`);
		await page.keyboard.press('Enter');
		await words(`written from far back, ${name}`);
		await page.waitForFunction(() => { const box = document.querySelector('.messages'); return box.scrollHeight - box.scrollTop - box.clientHeight < 130; });
		await loaded(page, long);
		await page.waitForTimeout(300);
		const mine = (await rows(page)).filter((row) => row.words.includes(`written from far back, ${name}`));
		assert.equal(mine.length, 1);
		said.push(mine[0].id);
		await everyRowOnce(`${name}, after writing`);
		await page.evaluate(() => { const box = document.querySelector('.messages'); box.scrollTop = box.scrollHeight; });
		said.push(await say(long, 'last for now'));
		assert.deepEqual(errors, [], 'no browser exceptions');
		await context.close();
		console.log(`PASS ${name}`);
	}
	boss.disconnect();
} catch (error) {
	await app.failed();
	throw error;
} finally {
	peer?.disconnect();
	await app.stop();
}
