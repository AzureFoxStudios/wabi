// The search field of a room, in the real app against an empty server of its own: a word from the very
// beginning is found with one question, and the room is not read back for it; more results than fit on a
// page; a question that waits, fails or finds nothing; what happens to results meanwhile; and from a
// result into the conversation. At desktop and phone width.
// WABI_SMOKE_SCREENSHOTS names a folder for pictures; without it none are kept.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startApp } from './signed-in-page.mjs';
import { historyOf, pages, personOnline } from './history-pages.mjs';
import { runInPage } from './smoke-shell.mjs';

const COUNT = 400;
/** These messages are about tea: more than two pages of results, all of them far back. */
const TEA = { from: 10, to: 90 };
const app = await startApp(chromium);
let peer;

try {
	const { api } = app;
	const owner = await api.register('search_owner');
	const other = await api.register('search_peer');
	const { status, body } = await api('/channels', { token: owner.token, body: { name: 'long', channel_type: 'text' } });
	assert.equal(status, 200, JSON.stringify(body));
	const room = body.id;
	assert.equal((await api(`/channels/${room}/join`, { token: other.token })).status, 200);
	const online = await personOnline(app.server.origin, other, 'search_peer');
	peer = online.socket;
	const said = [];
	const words = (n) => (n === 3 ? 'The Quokka sleeps' : n >= TEA.from && n < TEA.to ? `tea number ${n}` : `line ${n}`);
	for (let n = 0; n < COUNT; n++) said.push(await online.say(room, words(n)));
	const aboutTea = said.slice(TEA.from, TEA.to);

	for (const [name, viewport] of [['desktop', { width: 1280, height: 860 }], ['phone', { width: 390, height: 780 }]]) {
		const context = await app.device({ viewport, deviceScaleFactor: process.env.WABI_SMOKE_SCREENSHOTS ? 2 : 1, ...(name === 'phone' ? { hasTouch: true, isMobile: true } : {}) });
		const page = await app.tab(context, owner);
		const errors = [];
		page.on('pageerror', (error) => errors.push(error.message));
		const view = historyOf(page);
		const shown = async () => (await view.rows()).map((row) => row.id);
		const line = (text) => page.locator('.messages').getByText(text, { exact: true }).first();
		const toolbar = page.locator('.search-results-toolbar');
		const says = (text) => toolbar.getByText(text, { exact: true }).waitFor();
		const field = page.locator('.stage-search input');
		const search = async (text) => {
			if (!await field.count()) await page.getByRole('button', { name: 'Search messages in #long' }).click();
			await field.fill(text);
		};
		await runInPage(page, async (room) => {
			// What the page asks the server for.
			const socket = (await import('/src/lib/socketConnection.ts')).getSocket();
			const real = socket.emit;
			window.__asked = [];
			socket.emit = function (event, request, ...rest) { if (event === 'load-history') window.__asked.push(request); return real.call(this, event, request, ...rest); };
			(await import('/src/lib/channelNavigation.ts')).openChannel(room);
		}, room);
		const asked = () => page.evaluate(() => window.__asked.splice(0).map(({ find, limit }) => ({ find, limit })));
		await line(`line ${COUNT - 1}`).waitFor();
		const before = await shown();
		await asked();

		// 1. A word that stands once, in the fourth message. Until the answer is there, nothing says that there is none.
		await pages(page, 'hold');
		await search('quokka');
		await says('Searching the whole channel…');
		assert.equal(await page.locator('.stream-start--search').count(), 0, `${name}: called nothing before the server answered`);
		assert.ok(!/result/.test(await toolbar.innerText()), `${name}: a number before the server answered`);
		await pages(page, 'pass');
		await says('1 result');
		await line('The Quokka sleeps').waitFor();
		assert.deepEqual(await shown(), [said[3]], `${name}: only what was found`);
		assert.deepEqual(await asked(), [{ find: { text: 'quokka' }, limit: 30 }], `${name}: one question, and no page of the room`);
		assert.equal(await page.locator('.messages .stream-start').count(), 0, `${name}: the results are not the beginning of the room`);
		await app.picture(page, `search-${name}-one`);

		// 2. More of them than a page. The older ones come when somebody goes up to them.
		await search('tea');
		await says('Newest 30 results');
		const older = page.locator('.messages .load-more-btn');
		for (let tries = 0; await older.count(); tries++) {
			assert.ok(tries < 50, `${name}: the results have an end`);
			await view.scrollTo(0);
			await older.click({ timeout: 2_000 }).catch(() => undefined); // it may have loaded by itself
			await page.waitForTimeout(100);
		}
		await says(`${aboutTea.length} results`);
		assert.deepEqual(await shown(), aboutTea, `${name}: every one of them once, in the order they were said`);
		assert.ok((await asked()).every(({ find }) => find?.text === 'tea'), `${name}: the room itself was not read back`);
		await app.picture(page, `search-${name}-many`);

		// 3. Meanwhile one is said, one is deleted, and one is about something else and then about tea again.
		const late = await online.say(room, `tea for ${name}`);
		await says(`${aboutTea.length + 1} results`);
		peer.emit('delete-message', { channelId: room, messageId: late });
		await says(`${aboutTea.length} results`);
		peer.emit('edit-message', { channelId: room, messageId: aboutTea[0], newText: 'coffee' });
		await says(`${aboutTea.length - 1} results`);
		peer.emit('edit-message', { channelId: room, messageId: aboutTea[0], newText: words(TEA.from) });
		await says(`${aboutTea.length} results`);

		// 4. A question the server does not answer, and one that finds nothing.
		await pages(page, 'fail');
		await search('number 12');
		await says('The whole channel could not be searched.');
		await app.picture(page, `search-${name}-failed`);
		await pages(page, 'pass');
		await toolbar.getByRole('button', { name: 'Try again' }).click();
		await says('1 result');
		assert.deepEqual(await shown(), [said[12]]);
		assert.equal(await toolbar.getByRole('button', { name: 'Try again' }).count(), 0);
		await search('xylophone');
		await says('0 results');
		await page.locator('.stream-start--search').waitFor();

		// 5. From a result into the conversation around it, which then reads on as always.
		await search('quokka');
		await says('1 result');
		await page.locator('.messages').getByRole('button', { name: /Show in conversation/ }).click();
		await view.standsAt(said[3], `${name}: the message that was found`);
		await view.everyRowOnce(said, `${name}: around the message that was found`);
		assert.ok((await shown()).length >= 20, `${name}: it stands among the others`);
		assert.equal(await toolbar.count(), 0, `${name}: the search is over`);

		// 6. A search that is taken back leaves the room as it was, and nothing of its own.
		await view.toLatest(room);
		await line(`line ${COUNT - 1}`).waitFor();
		await search('tea');
		await says('Newest 30 results');
		await search('');
		await line(`line ${COUNT - 1}`).waitFor();
		assert.equal((await shown()).at(-1), before.at(-1), `${name}: at the latest message`);
		assert.equal(await page.evaluate(async (room) => (await import('/src/lib/historyRuns.ts')).runsOf(room).length, room), 2, `${name}: no rows of a search stay`);
		assert.deepEqual(errors, [], 'no browser exceptions');
		await context.close();
		console.log(`PASS ${name}`);
	}
} catch (error) {
	await app.failed();
	throw error;
} finally {
	peer?.disconnect();
	await app.stop();
}
