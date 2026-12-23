// Reading back in private chats, in the real app against an empty server of its own: a direct chat, a
// group and an encrypted chat, page by page to the first message and forward again; what happens to
// messages meanwhile; a page that fails; jumps by link, quote and pin; one chat in the center and
// beside it; and changing chats while a page is on its way. At desktop and phone width.
// WABI_SMOKE_SCREENSHOTS names a folder for pictures; without it none are kept.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startApp } from './signed-in-page.mjs';
import { waitForState } from './office-state-wait.mjs';
import { historyOf, pages, personOnline } from './history-pages.mjs';

const COUNT = 400;
/** One part only, by name (direct, group, sealed); without it all of them. */
const only = process.argv[2];
const SEALED = 130;
const DESKTOP = { width: 1500, height: 860 };
const PHONE = { width: 390, height: 780 };
const CENTER = '.dm-messages';
const BESIDE = '.dm-conversation-messages';
const app = await startApp(chromium);
const online = [];

const until = async (page, what, ask) => {
	for (let tries = 0; !(await ask()); tries++) {
		assert.ok(tries < 300, what);
		await page.waitForTimeout(50);
	}
};

try {
	const { api } = app;
	const anna = await api.register('private_anna');
	const ben = await api.register('private_ben');
	const cleo = await api.register('private_cleo');
	const benOnline = await personOnline(app.server.origin, ben, 'private_ben');
	const cleoOnline = await personOnline(app.server.origin, cleo, 'private_cleo');
	online.push(benOnline, cleoOnline);
	const direct = async (from, to) => {
		const made = from.heard('dm-created');
		from.socket.emit('create-dm', { targetUserId: `user-${to.id}` });
		return (await made).channelId;
	};
	const readable = async (channelId, people) => {
		for (const person of people) assert.equal((await api(`/e2ee/channels/${channelId}/allow-server-readable`, { token: person.token })).status, 200);
	};
	const dm = await direct(benOnline, anna);
	await readable(dm, [anna, ben]);
	const other = await direct(cleoOnline, anna);
	await readable(other, [anna, cleo]);
	const answered = benOnline.heard('group-operation-result');
	benOnline.socket.emit('create-group', { requestId: crypto.randomUUID(), groupName: 'Old friends', userIds: [`user-${anna.id}`, `user-${cleo.id}`] });
	const group = (await answered).channelId;
	await readable(group, [anna, ben, cleo]);
	const words = (n) => (n % 40 === 15 ? `line ${n}\n${'one of very many lines\n'.repeat(40)}` : `line ${n}`);
	const fill = async (channelId) => { const said = []; for (let n = 0; n < COUNT; n++) said.push(await benOnline.say(channelId, words(n))); return said; };
	const said = { [dm]: !only || only === 'direct' ? await fill(dm) : [], [group]: !only || only === 'group' ? await fill(group) : [] };
	await cleoOnline.say(other, 'the only one here');

	const enter = async (viewport, who = anna) => {
		const phone = viewport === PHONE;
		const context = await app.device({ viewport, deviceScaleFactor: process.env.WABI_SMOKE_SCREENSHOTS ? 2 : 1, ...(phone ? { hasTouch: true, isMobile: true } : {}) });
		const page = await app.tab(context, who);
		const errors = [];
		page.on('pageerror', (error) => errors.push(error.message));
		const open = async (channelId) => {
			await waitForState(page, async (id) => {
				let known; (await import('/src/lib/channelStore.ts')).channels.subscribe((list) => { known = list.some((channel) => channel.id === id); })();
				return known;
			}, channelId);
			await page.evaluate(async (id) => (await import('/src/lib/channelNavigation.ts')).openChannel(id), channelId);
		};
		/** Press a link in the app. */
		const follow = (channelId, id) => page.evaluate(({ channelId, id }) => {
			const link = Object.assign(document.createElement('a'), { href: `#channel/${channelId}/message/${id}` });
			document.body.append(link);
			link.click();
			link.remove();
		}, { channelId, id });
		return { page, errors, open, follow, text: (words, box = CENTER) => page.locator(box).getByText(words, { exact: true }).first().waitFor(), close: () => context.close() };
	};
	/** Up to the first message by scrolling; whatever is on screen stays there when a page comes in. */
	const toTheBeginning = async (page, view, name) => {
		const older = page.locator(`${CENTER} .load-more-btn`);
		for (let step = 0; step < 60 && await older.count(); step++) {
			await view.scrollTo(260);
			await view.scrollBy(-30);
			const before = await view.inView();
			await view.loaded(chat);
			await page.waitForTimeout(120);
			const after = new Map((await view.rows()).map((row) => [row.id, row.top]));
			for (const row of before) assert.ok(Math.abs(after.get(row.id) - row.top) <= 2, `${name}: ${row.words.slice(0, 20)} moved from ${row.top} to ${after.get(row.id)}`);
		}
		assert.equal(await older.count(), 0, `${name}: the beginning is reached`);
		await page.locator(`${CENTER} .stream-start`).getByText('Beginning of conversation').waitFor();
		assert.equal(await page.locator(`${CENTER} .ml-stream > [role="status"]`).innerText(), 'Beginning of conversation');
	};
	let chat = dm;

	for (const [kind, channelId, name, viewport] of [['dm', dm, 'dm-desktop', DESKTOP], ['group', group, 'group-phone', PHONE]]) {
		if (only && only !== (kind === 'dm' ? 'direct' : 'group')) continue;
		chat = channelId;
		const lines = said[channelId];
		const { page, errors, open, follow, text, close } = await enter(viewport);
		const view = historyOf(page, CENTER);
		await open(channelId);
		await text(`line ${COUNT - 1}`);

		// 1. A page that fails says so, and "Try again" loads it; one on its way says so too.
		await page.waitForTimeout(300);
		await pages(page, 'fail');
		await view.scrollTo(300);
		await page.getByText('Older messages did not load.').waitFor();
		await app.picture(page, `private-${name}-failed`);
		await pages(page, 'hold');
		await page.locator(CENTER).getByRole('button', { name: 'Try again' }).click();
		await page.locator(`${CENTER} .load-more-btn[aria-busy="true"]`).waitFor();
		assert.equal(await page.locator(`${CENTER} .load-more-btn`).innerText(), 'Loading…');
		// 2. Another chat is opened while that page is on its way: it does not land there.
		await open(other);
		await text('the only one here');
		await pages(page, 'pass');
		await page.waitForTimeout(400);
		assert.equal((await view.rows()).length, 1);
		assert.equal((await view.store('channelMessages', other)).length, 1);
		await open(channelId);
		await text(`line ${COUNT - 1}`);

		// 3. To the first message. Only a part is held; the list beside it still knows the latest.
		await page.waitForTimeout(300);
		await toTheBeginning(page, view, name);
		let drawn = await view.everyRowOnce(lines, `${name}, at the beginning`);
		assert.equal(drawn[0], lines[0]);
		assert.ok(drawn.length <= 330, `${drawn.length} rows are held`);
		assert.equal((await view.store('channelMessages', channelId, { view: false })).at(-1).id, lines.at(-1), 'lists read the latest message');
		await view.scrollTo(0);
		await app.picture(page, `private-${name}-beginning`);

		// 4. Meanwhile: a new message is counted; edits, reactions, pins and deletions reach old rows.
		const seen = await view.inView();
		lines.push(await benOnline.say(channelId, 'last for now'));
		await page.locator('.dm-jump-latest').getByText('1 new').waitFor();
		assert.ok(!(await view.rows()).some((row) => row.id === lines.at(-1)));
		const { socket } = benOnline;
		socket.emit('join-channel', channelId);
		socket.emit('edit-message', { channelId, messageId: lines[3], newText: `edited in ${name}` });
		await text(`edited in ${name}`);
		socket.emit('add-emoji-reaction', { channelId, messageId: lines[2], emojiId: '👍' });
		await until(page, 'the reaction is there', async () => (await view.store('channelMessages', channelId)).find((row) => row.id === lines[2])?.reactions?.['👍']);
		socket.emit('delete-message', { channelId, messageId: lines[5] });
		await page.locator(`${CENTER} [data-message-id="${lines[5]}"]`).waitFor({ state: 'detached' });
		const deleted = lines.splice(5, 1)[0];
		assert.ok(Math.abs((await view.rows()).find((row) => row.id === seen[0].id).top - seen[0].top) <= 2, 'and none of it moves the page');

		// 5. Down again to the latest, meeting every message once.
		const met = new Set(drawn);
		for (let step = 0; step < 200 && !met.has(lines.at(-1)); step++) {
			await view.scrollBy(900);
			await view.loaded(channelId);
			for (const id of await view.everyRowOnce(lines, `${name}, on the way down`)) met.add(id);
		}
		assert.deepEqual(lines.filter((id) => !met.has(id)), [], 'every message was met');
		await view.scrollTo('end');
		await page.waitForTimeout(100);
		lines.push(await benOnline.say(channelId, `live in ${name}`));
		await text(`live in ${name}`);
		await page.waitForFunction((box) => { const found = document.querySelector(box); return found.scrollHeight - found.scrollTop - found.clientHeight < 5; }, CENTER);

		// 6. Jumps: a link from elsewhere, one that is gone, a quote, a pin.
		await open(other);
		await text('the only one here');
		await follow(channelId, lines[40]);
		await view.standsAt(lines[40], 'the message of a link');
		await view.everyRowOnce(lines, `${name}, after a link`);
		await app.picture(page, `private-${name}-jump`);
		await follow(channelId, deleted);
		await page.getByText('That message is no longer here.').first().waitFor();
		await view.standsAt(lines[40], 'the place before a jump that failed');
		await page.locator('.dm-jump-latest').click();
		await text(`live in ${name}`);
		lines.push(await benOnline.say(channelId, 'about an old one', { replyTo: lines[80] }));
		await page.locator(`${CENTER} [data-message-id="${lines.at(-1)}"] .reply-preview`).click();
		await view.standsAt(lines[80], 'the quoted message');
		const pinned = page.waitForFunction(() => document.querySelector('.dm-pins-action, .dm-header-more'));
		socket.emit('toggle-pin-message', { channelId, messageId: lines[20] });
		await pinned;
		if (viewport === PHONE) {
			await until(page, 'the pin is known', () => page.evaluate(async (id) => { let pins; (await import('/src/lib/channelPins.ts')).channelPins.subscribe((all) => { pins = all[id]; })(); return pins?.length === 1; }, channelId));
			await page.locator('.dm-header-more').click();
			await page.getByRole('menuitem', { name: /Pinned/ }).click();
		} else await page.locator('.dm-pins-action').click();
		await app.picture(page, `private-${name}-pins`);
		await page.locator('.pins-list').getByRole('button', { name: /Jump/ }).click();
		await view.standsAt(lines[20], 'the pinned message');
		socket.emit('toggle-pin-message', { channelId, messageId: lines[20] });

		// 7. The same chat in the center and beside it: each keeps its own place.
		if (viewport === DESKTOP) {
			await page.evaluate(async ({ id, ben }) => (await import('/src/lib/layoutStore.ts')).layoutStore.openDM(id, { id: `user-${ben}`, username: 'private_ben', dbUserId: ben }), { id: channelId, ben: ben.id });
			const beside = historyOf(page, BESIDE);
			await page.locator(BESIDE).getByText('about an old one').first().waitFor();
			await page.waitForTimeout(400);
			await view.standsAt(lines[20], 'the center when the chat opens beside it');
			await follow(channelId, lines[150]);
			await view.standsAt(lines[150], 'a jump in the center');
			assert.ok((await beside.inView()).some((row) => row.id === lines.at(-1)), 'the view beside it stays at the end');
			await beside.scrollTo(400);
			await beside.scrollTo(200);
			await page.waitForTimeout(500);
			const there = (await beside.inView())[1];
			await follow(channelId, lines[10]);
			await view.standsAt(lines[10], 'another jump in the center');
			assert.ok(Math.abs((await beside.rows()).find((row) => row.id === there.id).top - there.top) <= 2, 'reading back beside it keeps its place');
			await app.picture(page, 'private-two-places');
			// Written beside it: that view goes to the end, the center stays.
			await page.locator('.dm-message-view .composer__field textarea').fill('written beside');
			await page.keyboard.press('Enter');
			await page.locator(BESIDE).getByText('written beside').first().waitFor();
			await page.waitForTimeout(400);
			assert.ok((await view.inView()).some((row) => row.id === lines[10]), 'the center stays where it is');
			const mine = (await beside.rows()).filter((row) => row.words.includes('written beside'));
			assert.equal(mine.length, 1);
			lines.push(mine[0].id);
			await page.evaluate(async () => (await import('/src/lib/layoutStore.ts')).layoutStore.closeRightPanel());
			// The lines move a little when the center has the whole width again, on a busy machine late.
			await page.locator(BESIDE).waitFor({ state: 'detached' });
		} else {
			// A link leads to the message also while the shared notes lie over the chat.
			await page.locator('.dm-header-more').click();
			await page.getByRole('menuitem', { name: 'Shared notes' }).click();
			await page.locator('.dm-stream.hidden').waitFor({ state: 'attached' });
			await follow(channelId, lines[60]);
			await view.standsAt(lines[60], 'a message under the notes');
		}

		// 8. The connection drops while somebody reads far back: they keep their place.
		await view.standsStill();
		const place = (await view.inView())[1];
		await page.evaluate(async () => (await import('/src/lib/socketConnection.ts')).getSocket().io.engine.close());
		await waitForState(page, async () => { let up; (await import('/src/lib/socketConnection.ts')).connected.subscribe((now) => { up = now; })(); return up; });
		await page.waitForTimeout(1200);
		const now = (await view.rows()).find((row) => row.id === place.id);
		assert.ok(now && Math.abs(now.top - place.top) <= 2, `${name}: the place is kept over a reconnect (${place.top}, ${now?.top})`);
		await view.everyRowOnce(lines, `${name}, after a reconnect`);

		// The same with the reader at the end: what was written while the connection was down is there.
		await view.toLatest(channelId);
		await page.locator(`${CENTER} [data-message-id="${lines.at(-1)}"]`).waitFor();
		await page.evaluate(async () => (await import('/src/lib/socketConnection.ts')).getSocket().io.engine.close());
		for (const n of [0, 1, 2]) lines.push(await benOnline.say(channelId, `missed ${n}, ${name}`));
		await text(`missed 2, ${name}`);
		await page.waitForTimeout(500);
		assert.deepEqual((await view.everyRowOnce(lines, `${name}, after missing some`)).slice(-3), lines.slice(-3));

		// 9. The chat is deleted on another device, or the group is left: nothing of it stays in memory.
		if (kind === 'dm') {
			const elsewhere = await personOnline(app.server.origin, anna, 'private_anna');
			online.push(elsewhere);
			elsewhere.socket.emit('delete-dm', { channelId });
		} else await page.evaluate(async (id) => { await (await import('/src/lib/socket.ts')).leaveGroup(id); }, channelId);
		await until(page, `nothing of the ${kind} is kept`, () => page.evaluate(async (id) => {
			let rows, pins;
			(await import('/src/lib/messageStore.ts')).channelMessages.subscribe((all) => { rows = Object.keys(all).filter((key) => key.startsWith(id)).length; })();
			(await import('/src/lib/channelPins.ts')).channelPins.subscribe((all) => { pins = all[id]; })();
			return rows === 0 && pins === undefined;
		}, channelId));
		assert.deepEqual(errors, [], 'no browser exceptions');
		await close();
		console.log(`PASS ${name}`);
	}

	if (!only || only === 'sealed') await sealedChat();

	async function sealedChat() {
		// An encrypted chat. Its messages can only be written by the app itself.
		const writer = await enter(DESKTOP, cleo);
		const reader = await enter(DESKTOP, ben);
		const sealed = await direct(cleoOnline, ben);
		chat = sealed;
		for (const each of [writer, reader]) await each.open(sealed);
		const encrypted = (page) => waitForState(page, async (id) => (await (await import('/src/lib/dm/dmE2eeState.ts')).prepareNewConversationEncryption(id))?.enabled === true, sealed);
		await encrypted(writer.page);
		await encrypted(reader.page);
		await writer.page.evaluate(async ({ id, count }) => {
			const { sendMessage } = await import('/src/lib/messageStore.ts');
			for (let n = 0; n < count; n++) {
				const sent = await sendMessage(id, n % 25 === 5 ? `secret ${n}\n${'one of many lines\n'.repeat(12)}` : `secret ${n}`);
				if (!sent.ok) throw new Error(sent.reason);
				// The order is that of the server: one after the other.
				if (n % 10 === 9) await new Promise((done) => setTimeout(done, 60));
			}
		}, { id: sealed, count: SEALED });
		await reader.text(`secret ${SEALED - 1}`);
		const stored = async () => {
			const rows = [];
			let before = '';
			for (;;) {
				const answer = benOnline.heard('history-loaded');
				benOnline.socket.emit('load-history', { channelId: sealed, requestId: 'all', limit: 100, ...(before ? { beforeMessageId: before } : {}) });
				const page = await answer;
				rows.unshift(...page.messages);
				if (!page.hasMore) return rows;
				before = page.messages[0].id;
			}
		};
		const envelopes = await stored();
		assert.equal(envelopes.length, SEALED);
		assert.ok(envelopes.every((row) => row.text.startsWith('wabi-e2ee-v1:')), 'the server holds only envelopes');
		const secrets = envelopes.map((row) => row.id);
		benOnline.socket.emit('join-channel', sealed);
		benOnline.socket.emit('toggle-pin-message', { channelId: sealed, messageId: secrets[8] });
		await writer.close();

		const { page, open, follow, text } = reader;
		for (const [name, viewport] of [['sealed-desktop', DESKTOP], ['sealed-phone', PHONE]]) {
			await page.setViewportSize(viewport);
			// Loaded again: this device has its keys, and no message.
			await page.reload();
			await page.locator('.main-content .chat-surface').waitFor();
			const view = historyOf(page, CENTER);
			await page.evaluate(() => {
				// Whatever is drawn, even for a moment, is never an envelope.
				window.__envelopes = 0;
				new MutationObserver(() => { if (document.body.innerText.includes('wabi-e2ee-v1:')) window.__envelopes += 1; }).observe(document.body, { subtree: true, childList: true, characterData: true });
			});
			await open(sealed);
			await text(`secret ${SEALED - 1}`);
			await toTheBeginning(page, view, name);
			await view.everyRowOnce(secrets, `${name}, at the beginning`);
			await text('secret 0');
			await text('secret 60');
			await app.picture(page, `private-${name}-beginning`);
			await page.locator(`${CENTER} .pins`).getByText('secret 8', { exact: true }).waitFor();
			// Written here: the row drawn while it is being sent is still the same one once it is confirmed.
			await page.evaluate((box) => {
				window.__sent = null;
				const found = document.querySelector(box);
				const look = () => { window.__sent ??= found.querySelector('[data-message-id^="optimistic:"]'); };
				new MutationObserver(look).observe(found, { subtree: true, childList: true, attributes: true, attributeFilter: ['data-message-id'] });
			}, CENTER);
			await page.locator('.dm-conversation .composer__field textarea').fill(`sealed on ${name}`);
			await page.keyboard.press('Enter');
			await text(`sealed on ${name}`);
			await page.waitForFunction(() => window.__sent && !window.__sent.dataset.messageId.startsWith('optimistic:'));
			await page.waitForTimeout(300);
			assert.deepEqual(await page.evaluate((words) => [window.__sent.isConnected, window.__sent.innerText.includes(words)], `sealed on ${name}`), [true, true], 'the row of a sent message stays');
			const mine = (await view.rows()).filter((row) => row.words.includes(`sealed on ${name}`));
			assert.equal(mine.length, 1);
			secrets.push(mine[0].id);
			await page.evaluate(async () => (await import('/src/lib/layoutStore.ts')).layoutStore.closeCenterDm());
			await follow(sealed, secrets[60]);
			await view.standsAt(secrets[60], `${name}: a link`);
			await text('secret 60');
			assert.equal(await page.evaluate(() => window.__envelopes), 0, 'no envelope is ever on screen');
			// What was opened is on screen and in memory, and written nowhere on this device.
			const written = await page.evaluate(async () => {
				const kept = [JSON.stringify({ ...localStorage }), JSON.stringify({ ...sessionStorage })];
				for (const { name } of await indexedDB.databases()) {
					const db = await new Promise((done, fail) => { const ask = indexedDB.open(name); ask.onsuccess = () => done(ask.result); ask.onerror = () => fail(ask.error); });
					for (const store of db.objectStoreNames) kept.push(JSON.stringify(await new Promise((done, fail) => { const ask = db.transaction(store).objectStore(store).getAll(); ask.onsuccess = () => done(ask.result); ask.onerror = () => fail(ask.error); })));
					db.close();
				}
				return kept.join('\n');
			});
			assert.ok(written.length > 100 && !/secret \d/.test(written), 'nothing readable is written on this device');
			console.log(`PASS ${name}`);
		}
		assert.deepEqual(reader.errors, [], 'no browser exceptions');
		await reader.close();

		// A new device has no key for what was said before it: every old page says so, like the latest.
		const fresh = await enter(DESKTOP, ben);
		const view = historyOf(fresh.page, CENTER);
		await fresh.open(sealed);
		await until(fresh.page, 'the messages say that they cannot be read', async () => (await view.rows()).length >= 50 && await fresh.page.locator(`${CENTER} .unreadable-row`).count() >= 50);
		await toTheBeginning(fresh.page, view, 'new device');
		assert.equal((await view.rows()).length, secrets.length);
		assert.equal(await fresh.page.locator(`${CENTER} .unreadable-row`).count(), secrets.length);
		await app.picture(fresh.page, 'private-new-device');
		await fresh.close();
		console.log('PASS a new device says what it cannot read');
	}
} catch (error) {
	await app.failed();
	throw error;
} finally {
	for (const { socket } of online) socket.disconnect();
	await app.stop();
}
