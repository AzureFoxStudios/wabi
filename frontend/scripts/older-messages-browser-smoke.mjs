// GOOD TEST. Caught: on a phone, a jump to a pinned message could land in the room that was
//   leaving. Fixed in b14154904.
// Reading back in a community room, in the real app against an empty server of its own: page by page
// to the first message and forward again, without a jump, a gap or a message shown twice; what happens
// to messages meanwhile; a page that fails; jumps to an old message; and changing rooms while a page
// is on its way; and a room is only called empty when the server has said so. Going up right after
// changing rooms keeps its place, and a picture that is late leaves the newest message in view.
// At desktop and phone width.
// WABI_SMOKE_SCREENSHOTS names a folder for pictures; without it none are kept.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startApp } from './signed-in-page.mjs';
import { waitForState } from './office-state-wait.mjs';
import { historyOf, pages, personOnline } from './history-pages.mjs';
import { runInPage } from './smoke-shell.mjs';

const COUNT = 420;
const app = await startApp(chromium);
let peer;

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
	const empty = await make('nothing yet');
	const online = await personOnline(app.server.origin, other, 'history_peer');
	peer = online.socket;
	const { say } = online;
	const said = [];
	for (let n = 0; n < COUNT; n++) said.push(await say(long, n % 40 === 15 ? `line ${n}\n${'one of very many lines\n'.repeat(40)}` : n % 7 ? `line ${n}` : `line ${n}\n${'a longer one '.repeat(n % 5 * 6)}`));
	await say(short, 'the only one here');
	peer.emit('join-channel', long);
	await new Promise((resolve) => peer.once('channel-messages', resolve));
	const boss = (await personOnline(app.server.origin, owner, 'history_owner')).socket;
	const pin = async (id) => { boss.emit('toggle-pin-message', { channelId: long, messageId: id }); await new Promise((resolve) => peer.once('message-pinned', resolve)); };

	for (const [name, viewport] of [['desktop', { width: 1280, height: 860 }], ['phone', { width: 390, height: 780 }]]) {
		const context = await app.device({ viewport, deviceScaleFactor: process.env.WABI_SMOKE_SCREENSHOTS ? 2 : 1, ...(name === 'phone' ? { hasTouch: true, isMobile: true } : {}) });
		const page = await app.tab(context, owner);
		const errors = [];
		page.on('pageerror', (error) => errors.push(error.message));
		const go = (room) => runInPage(page, async (room) => (await import('/src/lib/channelNavigation.ts')).openChannel(room), room);
		const words = (text) => page.locator('.messages').getByText(text, { exact: true }).first().waitFor();
		const toast = (text) => page.getByText(text).first().waitFor();
		const view = historyOf(page);
		const { rows, inView, scrollBy, store, loaded } = view;
		const everyRowOnce = (what) => view.everyRowOnce(said, what);

		// 0. On a weak signal the answer takes seconds. Until it is there nobody knows whether the room is empty.
		await runInPage(page, async () => {
			const socket = (await import('/src/lib/socketConnection.ts')).getSocket();
			const real = socket.onevent;
			const waiting = [];
			socket.onevent = function (packet) { if (packet.data[0] === 'channel-messages' && !window.__answered) waiting.push(packet); else real.call(this, packet); };
			window.__answer = () => { window.__answered = true; for (const packet of waiting.splice(0)) real.call(socket, packet); };
			window.__held = () => waiting.length;
		});
		const calledEmpty = page.locator('.messages-pane').getByText('No messages yet.');
		for (const [room, comes] of [[short, page.locator('.messages').getByText('the only one here', { exact: true }).first()], [empty, calledEmpty]]) {
			await page.evaluate(() => { window.__answered = false; });
			await go(room);
			await page.waitForFunction(() => window.__held() > 0);
			await page.locator('.stream-older--first').waitFor();
			await page.waitForTimeout(300);
			assert.equal(await calledEmpty.count(), 0, `${name}: called empty before the server answered`);
			await page.evaluate(() => window.__answer());
			await comes.waitFor();
			await page.locator('.stream-older--first').waitFor({ state: 'detached' });
		}
		// The server refuses to open a room: that is said, with a way to ask again that opens it.
		const refused = await make(`refused ${name}`);
		await runInPage(page, async (refused) => {
			const socket = (await import('/src/lib/socketConnection.ts')).getSocket();
			const real = socket.onevent;
			socket.onevent = function (packet) {
				if (packet.data[0] !== 'channel-messages' || packet.data[1].channelId !== refused || window.__refused) return real.call(this, packet);
				window.__refused = true;
				real.call(this, { ...packet, data: ['join-error', { channelId: refused, error: 'Messages could not be loaded' }] });
			};
		}, refused);
		await go(short); // the empty room is still fading out when the next one is there
		await words('the only one here');
		await calledEmpty.waitFor({ state: 'detached' });
		await go(refused);
		const again = page.locator('.messages-pane').getByRole('button', { name: 'Try again' });
		await again.waitFor();
		assert.equal(await calledEmpty.count(), 0, `${name}: a room that was refused is called empty`);
		await again.click();
		await calledEmpty.waitFor();

		await go(short);
		await words('the only one here');
		// The request to open a room gets lost: Wabi asks again by itself, nobody presses anything.
		const lost = await make(`lost ${name}`);
		await calledEmpty.waitFor({ state: 'detached' });
		let tries = 0;
		const requests = (url) => url.pathname.endsWith(`/${lost}/join`);
		await page.route(requests, (route) => (tries++ ? route.continue() : route.abort()));
		await go(lost);
		await calledEmpty.waitFor();
		assert.ok(tries > 1, `${name}: asked ${tries} times`);
		await page.unroute(requests);
		await go(short);
		await words('the only one here');
		await go(long);
		await words(said.length === COUNT ? `line ${COUNT - 1}` : 'last for now');
		assert.equal((await rows()).length >= 50, true);

		// Going up right after changing rooms: the room before still fades above this one, and then it is gone.
		// Nothing on screen moves, whether the browser holds on to the rows itself or, as on an iPhone, does not.
		// Only when an older page comes in while the new room still glides into place (22 px), some of that way stays.
		const change = async (read) => {
			await go(short);
			await words('the only one here');
			await page.waitForFunction(() => document.querySelectorAll('.messages > .messages-pane').length === 1);
			await runInPage(page, async ({ room, read }) => {
				const frame = () => new Promise(requestAnimationFrame);
				const box = document.querySelector('.messages');
				const panes = () => [...box.querySelectorAll(':scope > .messages-pane')];
				const rowsHere = () => [...(panes().find((pane) => !pane.inert)?.querySelectorAll('[data-message-id]') ?? [])];
				const gone = async () => { while (panes().length > 1) await frame(); for (let n = 0; n < 4; n++) await frame(); };
				(await import('/src/lib/channelNavigation.ts')).openChannel(room);
				while (panes().length < 2 || rowsHere().length < 50) await frame();
				if (!read) {
					await gone();
					// The list is moved a little, and before the browser tells of it a picture gets its height.
					box.scrollTop -= 1;
					rowsHere().at(-1).style.paddingBottom = '600px';
					for (let n = 0; n < 5; n++) await frame();
					const left = box.scrollHeight - box.scrollTop - box.clientHeight;
					rowsHere().at(-1).style.paddingBottom = '';
					window.__place = { left };
					return;
				}
				box.scrollTop -= 600;
				// Without the way the new room still glides in.
				const stands = (row) => row.getBoundingClientRect().top - box.getBoundingClientRect().top - new DOMMatrix(getComputedStyle(row.closest('.messages-pane')).transform).m42;
				const row = rowsHere().find((row) => stands(row) >= 0), before = stands(row), both = panes().length;
				await gone();
				window.__place = { both, moved: stands(row) - before };
			}, { room: long, read });
			return page.evaluate(() => window.__place);
		};
		for (const itself of [true, false]) {
			const rule = itself ? null : await page.addStyleTag({ content: '.messages { overflow-anchor: none !important; }' });
			for (let round = 0; round < (itself ? 6 : 1); round++) {
				const { both, moved } = await change(true);
				assert.equal(both, 2, `${name}: the room before was still there`);
				assert.ok(Math.abs(moved) <= 30, `${name}: the page moved by ${moved} when the room before was gone (${itself ? 'held by the browser' : 'not held by the browser'}, ${round})`);
			}
			await rule?.evaluate((style) => style.remove());
		}
		const { left } = await change(false);
		assert.ok(left <= 2, `${name}: a picture that got its height late hides the newest message, ${left} px further down`);

		// 1. A page comes in above while somebody reads, further down or waiting at the very top: nothing under their eyes moves.
		for (const [top, edited] of [[460, false], [0, false], [0, true]]) {
			const what = `${name}, read from ${top}${edited ? ', edited meanwhile' : ''}`;
			await loaded(long);
			await pages(page, 'hold');
			await view.scrollTo(500);
			await page.locator('.load-more-btn[aria-busy="true"]').waitFor();
			assert.equal(await page.locator('.load-more-btn').innerText(), 'Loading…');
			if (top) await app.picture(page, `${name}-loading`);
			await scrollBy(top - 500);
			assert.equal(await page.evaluate(() => document.querySelector('.messages').scrollTop), top, `${what}: the place to read from`);
			const before = await inView();
			const drawn = await rows();
			const [first] = drawn;
			assert.equal(before.some((row) => row.id === first.id), !top, `${what}: the first row is in view only at the top`);
			// The first message gets longer in the same moment the page comes in.
			if (edited) await runInPage(page, async ({ room, id }) => {
				const socket = (await import('/src/lib/socketConnection.ts')).getSocket();
				const { channelMessages } = await import('/src/lib/messageStore.ts');
				const key = (await import('/src/lib/historyRuns.ts')).runsOf(room).at(-1);
				const real = socket.onevent;
				socket.onevent = function (packet) {
					if (packet.data[0] === 'history-loaded') {
						socket.onevent = real;
						channelMessages.update((all) => ({ ...all, [key]: all[key].map((row) => (row.id === id ? { ...row, text: `${row.text}\nand more\nand more` } : row)) }));
					}
					return real.call(this, packet);
				};
			}, { room: long, id: first.id });
			await pages(page, 'pass');
			await page.waitForFunction((count) => document.querySelectorAll('.messages [data-message-id]').length > count, drawn.length);
			await page.waitForTimeout(200);
			const after = new Map((await rows()).map((row) => [row.id, row]));
			const now = after.get(first.id);
			assert.ok(now.begins - now.top < first.begins - first.top - 10, `${what}: the first row has lost the name above its words`);
			if (edited) assert.ok(now.bottom - now.begins > first.bottom - first.begins + 20, `${what}: it got longer`);
			for (const row of edited ? [first] : before) {
				for (const edge of edited ? ['begins'] : row.id === first.id ? ['begins', 'bottom'] : ['top', 'begins', 'bottom']) {
					const moved = after.get(row.id)[edge] - row[edge];
					assert.ok(Math.abs(moved) <= 2, `${what}: ${row.words.split('\n').at(-1).slice(0, 20)} moved by ${moved} (${edge})`);
				}
			}
			await everyRowOnce(`${what}, a page back`);
		}

		// 2. On to the beginning, by keyboard. The room says when it is there, and holds only a part.
		await loaded(long);
		for (let step = 0; step < 30 && await page.locator('.load-more-btn').count(); step++) {
			await loaded(long);
			const button = page.locator('.load-more-btn');
			if (!await button.count()) break;
			// The focus stays on the button from one page to the next.
			if (!step) await button.focus();
			await page.keyboard.press('Enter');
			await page.waitForTimeout(60);
		}
		await loaded(long);
		await page.locator('.stream-start').getByText('long').first().waitFor();
		assert.equal(await page.locator('.ml-stream > [role="status"]').innerText(), 'Beginning of conversation');
		assert.ok(await page.evaluate(() => document.querySelector('.stream-start').contains(document.activeElement)), 'the focus went on to the beginning');
		await page.evaluate(() => { document.querySelector('.messages').scrollTop = 0; });
		let drawn = await everyRowOnce(`${name}, at the beginning`);
		assert.equal(drawn[0], said[0]);
		assert.ok(drawn.length <= 320, `${drawn.length} rows are held`);
		assert.ok((await store('channelMessages', long)).length <= 320);
		await app.picture(page, `${name}-beginning`);

		// 3. Meanwhile: a new message is counted, not put below the old ones; changes reach old rows.
		const seen = await inView();
		said.push(await say(long, 'last for now'));
		for (let tries = 0; await store('channelMissedMessages', long) !== 1; tries++) { assert.ok(tries < 200, 'it is counted'); await page.waitForTimeout(50); }
		assert.ok(!(await rows()).some((row) => row.id === said.at(-1)));
		if (name === 'desktop') assert.match(await page.locator('.stream-jump__btn').innerText(), /1 new/);
		peer.emit('edit-message', { channelId: long, messageId: said[3], newText: `edited on ${name}` });
		await words(`edited on ${name}`);
		peer.emit('add-emoji-reaction', { channelId: long, messageId: said[2], emojiId: '👍' });
		for (let tries = 0; !(await store('channelMessages', long)).find((message) => message.id === said[2])?.reactions?.['👍']; tries++) { assert.ok(tries < 200, 'the reaction is there'); await page.waitForTimeout(50); }
		peer.emit('delete-message', { channelId: long, messageId: said[5] });
		await page.locator(`[data-message-id="${said[5]}"]`).waitFor({ state: 'detached' });
		const deleted = said.splice(5, 1)[0];
		assert.ok(Math.abs((await rows()).find((row) => row.id === seen[0].id).top - seen[0].top) <= 2, 'and none of it moves the page');

		// 4. Down again to the latest message, meeting every message once.
		const met = new Set(drawn);
		for (let step = 0; step < 200 && !met.has(said.at(-1)); step++) {
			await scrollBy(700);
			await loaded(long);
			for (const id of await everyRowOnce(`${name}, on the way down`)) met.add(id);
		}
		assert.deepEqual(said.filter((id) => !met.has(id)), [], 'every message was met');
		assert.equal(await store('channelHasNewerHistory', long) ?? false, false);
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
		const had = (await rows()).length;
		await page.getByRole('button', { name: 'Try again' }).click();
		await page.waitForFunction((had) => document.querySelectorAll('.messages [data-message-id]').length > had, had);
		assert.equal(await page.getByText('Older messages did not load.').count(), 0);

		// 6. Changing rooms while a page is on its way: it does not land in the other room.
		await loaded(long);
		await pages(page, 'hold');
		await page.evaluate(() => { document.querySelector('.messages').scrollTop = 300; });
		await page.locator('.load-more-btn[aria-busy="true"]').waitFor();
		await go(short);
		await words('the only one here');
		await pages(page, 'pass');
		await page.waitForTimeout(500);
		assert.equal((await store('channelMessages', short)).length, 1);
		assert.equal((await rows()).length, 1);

		// 7. Jumps: a link, a pinned message, a quoted one, a search result, and one that is gone.
		const standsAt = async (id, what) => { await view.standsAt(id, what); await everyRowOnce(what); };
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
		await runInPage(page, async (room) => (await import('/src/lib/channelPins.ts')).loadPins(room), long);
		await page.locator('.pins').waitFor();
		await page.evaluate(() => { const box = document.querySelector('.messages'); box.scrollTop = box.scrollHeight; });
		const pinButton = page.locator('.stage-a__pins, [aria-controls][aria-haspopup="dialog"]').filter({ has: page.locator('.w-count') }).first();
		if (await pinButton.count() && await pinButton.isVisible()) {
			await pinButton.click();
			await page.locator('.stage-pop__jump').first().click();
		} else await runInPage(page, async ({ room, id }) => (await import('/src/lib/messageLinks.ts')).openMessage(room, id), { room: long, id: said[60] });
		await standsAt(said[60], 'the pinned message');
		// While one room gives way to the next, what leaves can stand behind the new rows for a moment.
		await runInPage(page, async ({ room, id }) => {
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
		await view.toLatest(long);
		await words(`about line 80, ${name}`);
		await page.locator(`[data-message-id="${said.at(-1)}"] .reply-preview`).click();
		await standsAt(said[80], 'the quoted message');

		await view.toLatest(long);
		await words(`about line 80, ${name}`);
		await runInPage(page, async () => (await import('/src/lib/components/chat/ChatHeader.svelte')).setChatSearchQuery('line 123'));
		await page.waitForTimeout(100);
		await runInPage(page, async () => {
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
		assert.ok((await rows()).length <= 320, 'what the search gathered is let go');

		// 8. The connection drops while somebody reads far back: they keep their place, and what
		//    changed meanwhile is there.
		const place = (await inView())[1];
		await runInPage(page, async () => (await import('/src/lib/socketConnection.ts')).getSocket().io.engine.close());
		peer.emit('edit-message', { channelId: long, messageId: said[124], newText: `changed away, ${name}` });
		await words(`changed away, ${name}`);
		await page.waitForTimeout(500);
		const now = (await rows()).find((row) => row.id === place.id);
		assert.ok(now && Math.abs(now.top - place.top) <= 2, `${name}: the place is kept over a reconnect (${place.top}, ${now?.top})`);

		// 9. Writing from far back goes to the end, where the new message stands.
		await page.locator('.composer__field textarea').fill(`written from far back, ${name}`);
		await page.keyboard.press('Enter');
		await words(`written from far back, ${name}`);
		await page.waitForFunction(() => { const box = document.querySelector('.messages'); return box.scrollHeight - box.scrollTop - box.clientHeight < 130; });
		await loaded(long);
		await page.waitForTimeout(300);
		const mine = (await rows()).filter((row) => row.words.includes(`written from far back, ${name}`));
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
