// Polls in a real browser: three people, vote, change, several answers, the end,
// an older message, private chats with and without encryption, a phone width, and a reload.
// Also a poll many messages back, two quick presses, one that ends while the page is open, over
// midnight, a change after votes, announcement posts, the Reader, the tray, and forwarding.
// A change and the votes of two windows that wait for the line, what the server refuses by itself,
// and `/poll` beside a GIF.
//
//   node scripts/polls-browser-smoke.mjs
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { chromium } from 'playwright';
import { io } from 'socket.io-client';
import { createServer } from './browser-check-setup.mjs';
import { emptyServer } from './disposable-server.mjs';
import { personOnline } from './history-pages.mjs';
import { waitForState } from './office-state-wait.mjs';
import { openDmConversation, waitForAppShell } from './smoke-shell.mjs';

const shots = process.env.WABI_E2E_SHOTS ?? await mkdtemp(`${tmpdir()}/wabi-polls-shots-`);
await mkdir(shots, { recursive: true });
// The picker asks Giphy only with a key. Nothing goes there: the pages answer themselves (GIF below).
process.env.VITE_GIPHY_API_KEY = 'browser-check';
const server = await emptyServer();
const proxy = Object.fromEntries(['/api', '/socket.io', '/uploads', '/health', '/readyz'].map((path) => [path, { target: server.origin, ws: path === '/socket.io' }]));
const vite = await createServer({ server: { host: '127.0.0.1', port: 0, proxy } });
await vite.listen();
const base = vite.resolvedUrls.local[0].replace(/\/$/, '');

const failed = [];
let page;
const part = async (what, run) => {
	const start = Date.now();
	try { await run(); console.log(`ok  ${what} (${Math.round((Date.now() - start) / 1000)} s)`); } catch (error) {
		failed.push(what);
		console.log(`not ok  ${what}\n${error.stack}`);
		await page?.screenshot({ path: `${shots}/failed-${failed.length}.jpg`, type: 'jpeg', quality: 70 }).catch(() => {});
	}
};
const api = async (path, token, body, method = 'POST') => {
	const response = await fetch(server.origin + path, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, ...(method === 'GET' ? {} : { body: JSON.stringify(body ?? {}) }) });
	const data = await response.json().catch(() => null);
	assert(response.ok, `${path}: ${response.status} ${JSON.stringify(data)}`);
	return data;
};
const password = randomUUID();
const owner = await api('/api/auth/register', null, { username: 'gardener', handle: 'gardener', password });
const friend = await api('/api/auth/register', null, { username: 'beekeeper', handle: 'beekeeper', password });
const third = await api('/api/auth/register', null, { username: 'miller', handle: 'miller', password });
const visitor = await api('/api/admin/policies/auth_policy', owner.accessToken, { mode: 'open', allowGuest: true, allowRegister: true, emailVerifyRequired: false })
	.then(() => api('/api/auth/guest', null, { username: 'passer_by' }));
const idOf = (made) => made.channelId ?? made.channel_id ?? made.id ?? made.channel?.id;
const chat = idOf(await api('/api/channels', owner.accessToken, { name: 'garden', channel_type: 'text' }));
const pollText = '```poll\nWhen do we play?\n- Friday, 21:00\n- Saturday, 20:00\n- I can\'t either day\none answer\n```';
const playText = '```poll\nWhen do we play tonight?\n- Friday, 21:00\n- Saturday, 20:00\n- I can\'t either day\none answer\n```';
const manyText = '```poll\nWhat should we bring?\n- Bread\n- Soup\n- Fruit\nseveral answers\n```';
const oldText = '```poll\nWhen do we play?\n- Friday\n- Saturday\n```';
const around = `Hey all, please vote:\n${pollText}\nThanks!`;
await api('/api/messages', owner.accessToken, { channel_id: chat, content: playText });
await api('/api/messages', owner.accessToken, { channel_id: chat, content: manyText });
await api('/api/messages', owner.accessToken, { channel_id: chat, content: oldText });
await api('/api/messages', owner.accessToken, { channel_id: chat, content: '```poll\nOnly one\n- A\n```' });
await api('/api/messages', owner.accessToken, { channel_id: chat, content: around });
await api('/api/messages', owner.accessToken, { channel_id: chat, content: `${pollText}\n\n${manyText}` });

const connect = async (account) => {
	const socket = io(server.origin, { reconnection: false, transports: ['websocket'], auth: { token: account.accessToken } });
	const next = (name, fits = () => true) => new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(`no ${name}`)), 20_000);
		socket.on(name, function heard(data) { if (fits(data)) { clearTimeout(timer); socket.off(name, heard); resolve(data); } });
	});
	const ready = next('init');
	socket.on('connect', () => socket.emit('join', account.user.username));
	await ready;
	return { socket, next };
};
const one = await connect(owner);
const other = await connect(friend);
await api('/api/friends/requests', owner.accessToken, { user_id: friend.user.id });
const { incoming } = await api('/api/friends', friend.accessToken, null, 'GET');
await api(`/api/friends/requests/${incoming[0].id}/accept`, friend.accessToken);
const dmMade = one.next('dm-created');
one.socket.emit('create-dm', { targetUserId: `user-${friend.user.id}` });
const dm = (await dmMade).channelId;
for (const account of [owner, friend]) await api(`/api/e2ee/channels/${dm}/allow-server-readable`, account.accessToken);
const clientMessageId = randomUUID();
const accepted = other.next('message-accepted', (receipt) => receipt.clientMessageId === clientMessageId);
other.socket.emit('message', { channelId: dm, clientMessageId, text: pollText, type: 'text' });
await accepted;
await api('/api/friends/requests', owner.accessToken, { user_id: third.user.id });
const millerFriends = await api('/api/friends', third.accessToken, null, 'GET');
await api(`/api/friends/requests/${millerFriends.incoming[0].id}/accept`, third.accessToken);
const secretMade = one.next('dm-created');
one.socket.emit('create-dm', { targetUserId: `user-${third.user.id}` });
const secret = (await secretMade).channelId;
one.socket.close();
other.socket.close();

// ── A second room, with people who write and vote without a screen ──────────
const SIGNS = [...'123456789'].map((n) => `003${n}-FE0F-20E3`);
const orchard = idOf(await api('/api/channels', owner.accessToken, { name: 'orchard', channel_type: 'text' }));
const news = idOf(await api('/api/channels', owner.accessToken, { name: 'harvest-news', channel_type: 'announcement' }));
for (const person of [friend, third]) for (const room of [orchard, news]) await api(`/api/channels/${room}/join`, person.accessToken);
const gardener = await personOnline(server.origin, { token: owner.accessToken }, 'gardener');
const beekeeper = await personOnline(server.origin, { token: friend.accessToken }, 'beekeeper');
const miller = await personOnline(server.origin, { token: third.accessToken }, 'miller');
for (const room of [orchard, news]) miller.socket.emit('join-channel', room);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** Who has which numbers under which message, as the server tells everybody. */
const numbers = new Map();
const numbersOf = (messageId, person) => [...numbers.get(`${messageId} ${person.user.id}`) ?? []].sort().join();
for (const [event, change] of [['emoji-reaction-added', 'add'], ['emoji-reaction-removed', 'delete']]) miller.socket.on(event, ({ messageId, userId, emojiId }) => {
	const key = `${messageId} ${userId}`;
	if (!numbers.has(key)) numbers.set(key, new Set());
	numbers.get(key)[change](SIGNS.indexOf(emojiId) + 1);
});
/** Until the server has exactly these numbers, and a moment later still. */
const has = async (messageId, person, wanted) => {
	for (let left = 100; left && numbersOf(messageId, person) !== wanted; left--) await sleep(100);
	await sleep(1200);
	assert.equal(numbersOf(messageId, person), wanted, `the numbers ${person.user.username} has on the server`);
};
const votes = (who, channelId, messageId, number) => who.socket.emit('add-emoji-reaction', { channelId, messageId, emojiId: SIGNS[number - 1] });
const pollOf = (question, answers, more = '') => `\`\`\`poll\n${question}\n${answers.map((answer) => `- ${answer}`).join('\n')}\n${more}\`\`\``;
const far = await gardener.say(orchard, `Look here first:\n${pollOf('Which tree comes first?', ['Apple', 'Pear', 'Plum'])}\nThank you!`);
votes(miller, orchard, far, 2);
for (let n = 1; n <= 130; n++) await gardener.say(orchard, `basket ${n}`);

const browser = await chromium.launch({ executablePath: process.env.WABI_BROWSER_EXECUTABLE || undefined });
const errors = [];
const GIF = Buffer.from('R0lGODlhAQABAIAAAP///wAAACH5BAAAAAAALAAAAAABAAEAAAICRAEAOw==', 'base64');
// A machine that builds something else beside this is slow.
const PATIENCE = Number(process.env.WABI_E2E_PATIENCE) || 60_000;
const open = async (options) => {
	const context = await browser.newContext(options);
	await context.route(/giphy\.com/, (route) => route.request().resourceType() === 'image'
		? route.fulfill({ contentType: 'image/gif', body: GIF })
		: route.fulfill({ json: { data: [{ id: 'wave', title: 'A wave', images: Object.fromEntries(['fixed_height', 'fixed_height_small'].map((size) => [size, { url: 'https://media.giphy.com/media/wave/200.gif', width: '1', height: '1' }])) }], pagination: { total_count: 1, count: 1, offset: 0 }, meta: { status: 200, msg: 'OK', response_id: 'browser-check' } }, headers: { 'access-control-allow-origin': '*' } }));
	const next = await context.newPage();
	next.setDefaultTimeout(PATIENCE);
	next.on('pageerror', (error) => errors.push(error.message));
	return next;
};
page = await open({ viewport: { width: 1280, height: 900 } });
const signIn = async (who, name) => {
	await who.goto(base);
	await who.locator('input[autocomplete="username"]').first().fill(name);
	await who.locator('input[type="password"]').first().fill(password);
	await who.keyboard.press('Enter');
	await waitForAppShell(who);
};
const go = (who, id) => who.evaluate(async (id) => (await import('/src/lib/channelNavigation.ts')).openChannel(id), id);
const card = (who = page) => who.locator('.poll').filter({ hasText: 'When do we play tonight?' }).first();
const pick = (who, name) => who.locator('.poll__choice[aria-pressed]').filter({ hasText: name });
/** Goes up through the room and down again until it is there: a card is only drawn when somebody comes near. */
const findHas = async (who, locator) => {
	await who.locator('.messages .message').first().waitFor();
	const scroller = who.locator('.messages').first(), one = locator.first();
	for (let step = 0, until = Date.now() + PATIENCE; Date.now() < until; step++) {
		if (await one.count()) {
			await one.scrollIntoViewIfNeeded().catch(() => {});
			if (await one.isVisible().catch(() => false)) return one;
		}
		await scroller.evaluate((el, way) => { el.scrollTop += way * 0.75 * el.clientHeight; }, step % 36 < 18 ? -1 : 1);
		await who.waitForTimeout(120);
	}
	throw new Error(`nowhere in the room: ${locator}`);
};
const findPoll = (who, text) => findHas(who, who.locator('.poll').filter({ hasText: text }));

await signIn(page, 'beekeeper');
await go(page, chat);
await findPoll(page, 'When do we play tonight?');
await part('before voting the card hides the bars', async () => {
	assert.equal(await card().locator('.poll__bar').count(), 0);
	assert.match(await card().innerText(), /have voted|has voted|Show results/);
	await card().screenshot({ path: `${shots}/before-voting.jpg`, type: 'jpeg', quality: 70 });
});
await part('a vote shows the bars', async () => {
	await pick(card(), 'Friday').click();
	await card().locator('.poll__bar').first().waitFor();
	assert.match(await card().innerText(), /1 has voted|1 have voted/);
	await card().screenshot({ path: `${shots}/after-voting.jpg`, type: 'jpeg', quality: 70 });
	assert.equal(await card().locator('.poll__unknown, .poll__face img, .poll__face canvas').count() > 0, true);
});
await part('pressing again takes the vote back, and another answer replaces it', async () => {
	await pick(card(), 'Friday').click();
	await pick(card(), 'Saturday').click();
	await card().locator('.poll__choice.picked').filter({ hasText: 'Saturday' }).waitFor();
});
await part('several answers can be picked together', async () => {
	const many = await findPoll(page, 'What should we bring?');
	await pick(many, 'Bread').click();
	await many.locator('.poll__choice.picked').filter({ hasText: 'Bread' }).waitFor();
	await pick(many, 'Soup').click();
	await many.locator('.poll__choice.picked').filter({ hasText: 'Soup' }).waitFor();
	assert.equal(await many.locator('.poll__choice.picked').count(), 2);
});
await part('an older poll without the one-answer line still works', async () => {
	assert.equal(await page.locator('.poll').filter({ hasText: 'When do we play?' }).count() >= 1, true);
});
await part('a block that is not a poll stays ordinary text', async () => {
	assert.equal(await page.locator('.poll').filter({ hasText: 'Only one' }).count(), 0);
	assert.match(await page.locator('.markdown-content').filter({ hasText: 'Only one' }).innerText(), /Only one/);
});
await part('two polls in one message: only the first takes votes', async () => {
	const both = await findHas(page, page.locator('.message').filter({ hasText: 'What should we bring?' }).filter({ hasText: 'When do we play?' }));
	const cards = both.locator('.poll');
	assert.equal(await cards.count(), 2);
	assert.equal(await cards.nth(0).locator('.poll__choice[aria-pressed]').count() > 0, true);
	assert.equal(await cards.nth(1).locator('.poll__choice[aria-pressed]').count(), 0);
	assert.equal(await cards.nth(1).locator('.poll__bar').count(), 0);
});
await part('the form makes a poll, /poll keeps the question, and the author can vote at once', async () => {
	await page.locator('textarea').last().fill('/poll Where do we eat?');
	await page.keyboard.press('Enter');
	await page.getByRole('dialog').waitFor();
	assert.equal(await page.locator('#poll-question').inputValue(), 'Where do we eat?');
	assert.equal(await page.locator('textarea').last().inputValue(), '', 'the words went into the form');
	assert.equal(await page.evaluate(() => Boolean(document.activeElement?.closest('[role="dialog"]'))), true, 'the form keeps the focus');
	await page.locator('#poll-question').fill('Who brings the cake?');
	const answers = page.locator('.poll-form input.w-field');
	await answers.nth(1).fill('Mira');
	await answers.nth(2).fill('Jonas');
	await page.screenshot({ path: `${shots}/form.jpg`, type: 'jpeg', quality: 70, animations: 'disabled' });
	await page.getByRole('button', { name: 'Send poll' }).click();
	const cake = page.locator('.poll').filter({ hasText: 'Who brings the cake?' });
	await cake.waitFor();
	await pick(cake, 'Mira').click();
	await cake.locator('.poll__choice.picked').filter({ hasText: 'Mira' }).waitFor();
});
await part('Poll in the menu leaves the words in the box', async () => {
	const box = page.locator('textarea').last();
	await box.fill('Please read this first');
	await page.getByRole('button', { name: /upload|attach|more|add/i }).first().click().catch(() => {});
	const pollItem = page.getByRole('menuitem', { name: 'Poll' });
	if (await pollItem.count()) await pollItem.click();
	else {
		await page.keyboard.press('Escape');
	}
	assert.equal(await box.inputValue(), 'Please read this first');
	await box.fill('');
});
await part('a private chat shows the same card', async () => {
	await openDmConversation(page, dm);
	await page.locator('.poll').filter({ hasText: 'When do we play?' }).waitFor();
});
await part('reload keeps the vote', async () => {
	await go(page, chat);
	await page.reload();
	await waitForAppShell(page);
	await go(page, chat);
	await findPoll(page, 'When do we play tonight?');
	await card().locator('.poll__choice.picked').filter({ hasText: 'Saturday' }).waitFor();
	assert.match(await card().innerText(), /1 has voted|1 have voted/);
});

const otherPage = await open({ viewport: { width: 1280, height: 900 } });
await signIn(otherPage, 'gardener');
await go(otherPage, chat);
await part('two people see each other\'s vote arrive', async () => {
	await findPoll(page, 'When do we play tonight?');
	await findPoll(otherPage, 'When do we play tonight?');
	await pick(card(otherPage), 'Friday').click();
	await card().getByText(/2 have voted|2 has voted/).waitFor();
	await card(otherPage).getByText(/2 have voted|2 has voted/).waitFor();
});
await part('who made it can end it, and a tie is a tie', async () => {
	await pick(card(), 'Friday').click();
	await pick(card(otherPage), 'Saturday').click();
	const cake = await findPoll(page, 'Who brings the cake?');
	await cake.getByRole('button', { name: 'Change poll' }).click();
	await page.getByRole('button', { name: 'End now' }).click();
	await cake.getByText(/Ended/).waitFor();
	await cake.screenshot({ path: `${shots}/ended.jpg`, type: 'jpeg', quality: 70 });
	await findPoll(otherPage, 'When do we play tonight?');
	await card(otherPage).getByRole('button', { name: 'Change poll' }).click();
	await otherPage.getByRole('button', { name: 'End now' }).click();
	await card(otherPage).getByText(/tie|Ended/).waitFor();
});
await part('changing a poll keeps the words around it', async () => {
	const row = await findHas(otherPage, otherPage.locator('.message').filter({ hasText: 'Hey all, please vote:' }).filter({ hasText: 'Thanks!' }));
	await row.locator('.poll').getByRole('button', { name: 'Change poll' }).click();
	await otherPage.locator('#poll-question').fill('When shall we play?');
	await otherPage.getByRole('button', { name: 'Save' }).click();
	await otherPage.getByText('Hey all, please vote:').waitFor();
	await otherPage.getByText('Thanks!').waitFor();
	await otherPage.locator('.poll').filter({ hasText: 'When shall we play?' }).waitFor();
});
await part('Edit on a message with other words opens the ordinary editor', async () => {
	const row = await findHas(otherPage, otherPage.locator('.message').filter({ hasText: 'Hey all, please vote:' }));
	await row.hover();
	await row.getByRole('button', { name: /edit/i }).click().catch(async () => {
		await row.click({ button: 'right' });
		await otherPage.getByRole('menuitem', { name: /edit/i }).click();
	});
	await otherPage.locator('.edit-mode, textarea').first().waitFor();
	assert.equal(await otherPage.getByRole('dialog').count(), 0);
	await otherPage.keyboard.press('Escape');
});

await part('an encrypted private chat shows the card', async () => {
	const miller = await open({ viewport: { width: 1280, height: 900 } });
	await signIn(miller, 'miller');
	await openDmConversation(otherPage, secret).catch(async () => { await otherPage.reload(); await openDmConversation(otherPage, secret); });
	await openDmConversation(miller, secret);
	for (const who of [otherPage, miller]) {
		const turnOn = who.getByRole('button', { name: 'Turn on experimental encryption' });
		if (await turnOn.count()) await turnOn.click();
		await who.locator('.dm-conversation textarea').first().waitFor();
	}
	await miller.locator('.dm-conversation textarea').first().fill(pollText);
	await miller.keyboard.press('Enter');
	await otherPage.locator('.dm-conversation .poll').filter({ hasText: 'When do we play?' }).waitFor();
	await pick(otherPage.locator('.dm-conversation .poll').filter({ hasText: 'When do we play?' }), 'Friday').click();
	await miller.locator('.dm-conversation .poll').getByText(/1 has voted|1 have voted/).waitFor();
	await miller.close();
});

// ── What the first reader found ─────────────────────────────────────────────
const messageOf = (who, text) => who.locator('.messages .message').filter({ hasText: text }).last();
const pollBy = (who, question) => who.locator('.messages .poll').filter({ hasText: question }).last();
/** These answers and no others, also after the room came back and was drawn anew. */
const shows = async (poll, answers) => {
	const now = () => poll.locator('.poll__answer').allInnerTexts();
	for (let left = 100; left && String(await now()) !== String(answers); left--) await sleep(100);
	await sleep(1200);
	assert.deepEqual(await now(), answers);
};
const picked = (poll) => poll.locator('.poll__choice.picked .poll__answer').allInnerTexts();
/** Every answer pressed in one go, before the page has heard anything of the first press. */
const pressAtOnce = (poll, answers) => poll.evaluate((el, answers) => {
	const keys = [...el.querySelectorAll('.poll__choice[aria-pressed]')];
	for (const answer of answers) keys.find((key) => key.textContent.includes(answer)).click();
}, answers);
/** What the server says about reactions comes late to this page, as on a weak line. */
const slowEcho = (who, ms) => who.evaluate(async (ms) => {
	const socket = (await import('/src/lib/socketConnection.ts')).getSocket();
	const real = socket.onevent;
	socket.onevent = function (packet) { if (String(packet.data[0]).startsWith('emoji-reaction')) setTimeout(() => real.call(this, packet), ms); else real.call(this, packet); };
}, ms);
const scrollUpTo = async (who, locator) => {
	for (let tries = 0; tries < 150 && !(await locator.count()); tries++) {
		await who.evaluate(() => { document.querySelector('.messages').scrollTop = 0; });
		await who.waitForTimeout(150);
	}
	await locator.first().scrollIntoViewIfNeeded();
};
const menuOf = async (who, text, item) => {
	await messageOf(who, text).getByText(text).filter({ visible: true }).first().click({ button: 'right' });
	await who.getByRole('menuitem', { name: item, exact: true }).click();
};
/** Every page of this browser window group loses its line, and knows it. */
const loseLine = async (who) => {
	await who.context().setOffline(true);
	for (const one of who.context().pages()) {
		await one.evaluate(async () => (await import('/src/lib/socketConnection.ts')).getSocket()?.io.engine.close());
		await waitForState(one, async () => { let on; (await import('/src/lib/socketConnectionState.ts')).connected.subscribe((now) => { on = now; })(); return !on; });
	}
};
const toast = (who, text) => who.getByText(text).first().waitFor();

await part('a poll more than 50 messages back counts its votes, and takes one vote from each person', async () => {
	await go(page, orchard);
	await page.locator('.messages').getByText('basket 130', { exact: true }).waitFor();
	const tree = pollBy(page, 'Which tree comes first?');
	await scrollUpTo(page, tree);
	const latest = await page.evaluate(async ({ room, id }) => {
		let rows; (await import('/src/lib/messageStore.ts')).channelMessages.subscribe((all) => { rows = all[room]; })();
		return { held: rows.length, has: rows.some((row) => row.id === id) };
	}, { room: orchard, id: far });
	assert(latest.held > 0 && !latest.has, `it is not among the latest ${latest.held}, or this shows nothing`);
	await tree.getByText('1 has voted').waitFor();
	await pick(tree, 'Plum').click();
	await tree.getByText('2 have voted').waitFor();
	await pick(tree, 'Apple').click();
	await has(far, friend, '1');
	assert.deepEqual(await picked(tree), ['Apple']);
	await tree.getByText('2 have voted').waitFor();
	await tree.screenshot({ path: `${shots}/far-back.jpg`, type: 'jpeg', quality: 70 });
});
await part('its maker finds the answers locked there, and ending it keeps the words around it', async () => {
	await go(otherPage, orchard);
	await otherPage.locator('.messages').getByText('basket 130', { exact: true }).waitFor();
	const tree = pollBy(otherPage, 'Which tree comes first?');
	await scrollUpTo(otherPage, tree);
	await tree.getByRole('button', { name: 'Change poll' }).click();
	await otherPage.locator('.poll-form').getByText('People have already voted').waitFor();
	assert.equal(await otherPage.locator('.poll-form input.w-field:disabled').count(), 3);
	await otherPage.getByRole('button', { name: 'End now' }).click();
	await tree.getByText(/Ended/).waitFor();
	const words = await messageOf(otherPage, 'Which tree comes first?').innerText();
	assert.match(words, /Look here first:[^]*Thank you!/);
});
await part('a poll that arrives at the end of the chat stays in view, though its card is taller than its words', async () => {
	await go(page, chat);
	await go(page, orchard);
	await page.locator('.messages').getByText('basket 130', { exact: true }).waitFor();
	for (const question of ['Who mows?', 'Who rakes?', 'Who rests?']) {
		await gardener.say(orchard, pollOf(question, ['Ann', 'Ben', 'Cleo', 'Dora', 'Eli', 'Finn']));
		await pollBy(page, question).waitFor();
		await page.waitForTimeout(400);
		const below = await page.locator('.messages').first().evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
		assert(below < 8, `${question} leaves ${below} px below the edge`);
	}
});
await part('two quick presses leave one vote, the last one', async () => {
	await go(page, chat);
	await go(page, orchard);
	const drink = await gardener.say(orchard, pollOf('What do we drink?', ['Juice', 'Tea', 'Water']));
	const poll = pollBy(page, 'What do we drink?');
	await poll.waitFor();
	await slowEcho(page, 800);
	await pressAtOnce(poll, ['Water', 'Juice']);
	await page.waitForTimeout(200);
	assert.deepEqual(await picked(poll), ['Juice'], 'the card shows the last press at once');
	await has(drink, friend, '1');
	await pressAtOnce(poll, ['Tea', 'Water', 'Tea']);
	await has(drink, friend, '2');
	assert.deepEqual(await picked(poll), ['Tea']);
	await poll.getByText('1 has voted').waitFor();
	await pressAtOnce(poll, ['Juice', 'Juice']);
	await has(drink, friend, '');
	assert.deepEqual(await picked(poll), []);
});
await part('a second vote nobody sees goes with the first', async () => {
	await go(page, orchard);
	const where = await gardener.say(orchard, pollOf('Where do we sit?', ['Barn', 'Meadow', 'Porch']));
	votes(beekeeper, orchard, where, 2);
	votes(beekeeper, orchard, where, 3);
	await has(where, friend, '2,3');
	const poll = pollBy(page, 'Where do we sit?');
	await poll.locator('.poll__choice.picked').waitFor();
	assert.deepEqual(await picked(poll), ['Meadow']);
	await pick(poll, 'Meadow').click();
	await has(where, friend, '');
});
await part('a vote without a line waits on the card, and goes out once', async () => {
	await go(page, orchard);
	const lunch = await gardener.say(orchard, pollOf('What is for lunch?', ['Stew', 'Pie', 'Salad']));
	const poll = pollBy(page, 'What is for lunch?');
	await poll.waitFor();
	await loseLine(page);
	await pressAtOnce(poll, ['Salad', 'Pie']);
	await poll.getByText("Your vote goes out when you're connected again.").waitFor();
	assert.deepEqual(await picked(poll), ['Pie']);
	await poll.screenshot({ path: `${shots}/waits-for-the-line.jpg`, type: 'jpeg', quality: 70 });
	await page.context().setOffline(false);
	await has(lunch, friend, '2');
	assert.deepEqual(await picked(poll), ['Pie']);
});
await part('the sign of an answer among the reactions is the same vote', async () => {
	await go(page, orchard);
	const sweets = await gardener.say(orchard, pollOf('Which sweets?', ['Fudge', 'Toffee', 'Mints']));
	const poll = pollBy(page, 'Which sweets?');
	await pick(poll, 'Toffee').click();
	await has(sweets, friend, '2');
	await menuOf(page, 'Which sweets?', 'Add reaction');
	await page.locator('.emoji-picker input[type="search"]').fill('keycap');
	await page.locator('.emoji-btn[title^="keycap: 1"]').first().click();
	await has(sweets, friend, '1');
	assert.deepEqual(await picked(poll), ['Fudge']);
});
await part('the answers lock while the form is open, as soon as somebody votes', async () => {
	await go(otherPage, chat);
	await go(otherPage, orchard);
	const music = await gardener.say(orchard, pollOf('Which music?', ['Fiddle', 'Drums']));
	const poll = pollBy(otherPage, 'Which music?');
	await poll.getByRole('button', { name: 'Change poll' }).click();
	const fields = otherPage.locator('.poll-form input.w-field');
	await fields.nth(1).fill('Silence');
	votes(miller, orchard, music, 1);
	await otherPage.locator('.poll-form').getByText('People have already voted').waitFor();
	assert.deepEqual([await fields.nth(1).inputValue(), await fields.nth(1).isDisabled()], ['Fiddle', true]);
	await fields.nth(0).fill('Which music tonight?');
	await otherPage.screenshot({ path: `${shots}/form-locked.jpg`, type: 'jpeg', quality: 70, animations: 'disabled' });
	await otherPage.getByRole('button', { name: 'Save' }).click();
	const after = pollBy(otherPage, 'Which music tonight?');
	await after.waitFor();
	assert.deepEqual(await after.locator('.poll__answer').allInnerTexts(), ['Fiddle', 'Drums']);
});
await part('once somebody has voted, the ordinary editor does not change the answers either', async () => {
	await go(otherPage, orchard);
	const fruit = await gardener.say(orchard, `Say now:\n${pollOf('Which fruit?', ['Quince', 'Medlar'])}`);
	votes(miller, orchard, fruit, 1);
	const poll = pollBy(otherPage, 'Which fruit?');
	await poll.getByText('1 has voted').waitFor();
	await menuOf(otherPage, 'Say now:', 'Edit message');
	const field = otherPage.locator('.edit-mode textarea');
	await field.waitFor();
	await otherPage.locator('.edit-mode').getByText('People have already voted').waitFor();
	const was = await field.inputValue();
	await field.fill(was.replace('Quince\n- Medlar', 'Medlar\n- Quince'));
	await otherPage.screenshot({ path: `${shots}/editor-locked.jpg`, type: 'jpeg', quality: 70 });
	await otherPage.locator('.edit-save').click();
	await sleep(800);
	assert.equal(await field.count(), 1, 'the editor stays open with the words');
	await field.fill(was.replace('Say now:', 'Say today:'));
	await otherPage.locator('.edit-save').click();
	await pollBy(page, 'Which fruit?').waitFor();
	await messageOf(page, 'Which fruit?').getByText('Say today:').waitFor();
	assert.deepEqual(await pollBy(page, 'Which fruit?').locator('.poll__answer').allInnerTexts(), ['Quince', 'Medlar']);
});
await part('somebody votes while a change of the answers waits for the line: it does not go out, and its words are not lost', async () => {
	await go(otherPage, orchard);
	const pie = await gardener.say(orchard, pollOf('Which pie?', ['Cherry', 'Rhubarb']));
	const poll = pollBy(otherPage, 'Which pie?');
	await poll.getByRole('button', { name: 'Change poll' }).click();
	await otherPage.locator('.poll-form input.w-field').nth(1).fill('Mushroom');
	await loseLine(otherPage);
	await otherPage.getByRole('button', { name: 'Save' }).click();
	await poll.locator('.poll__answer').filter({ hasText: 'Mushroom' }).waitFor();
	votes(miller, orchard, pie, 1);
	await has(pie, third, '1');
	await otherPage.context().setOffline(false);
	const row = messageOf(otherPage, 'Which pie?');
	await row.getByText('People have already voted, so only the question and the end can change.').waitFor();
	await row.getByText('Mushroom').first().waitFor();
	await shows(poll, ['Cherry', 'Rhubarb']);
	await otherPage.screenshot({ path: `${shots}/waiting-change-refused.jpg`, type: 'jpeg', quality: 70 });
	await go(page, orchard);
	await shows(pollBy(page, 'Which pie?'), ['Cherry', 'Rhubarb']);
});
await part('two windows without a line: the later press counts, and with several answers both stay', async () => {
	await go(page, orchard);
	const single = await gardener.say(orchard, pollOf('Which cheese?', ['Brie', 'Gouda', 'Feta']));
	const several = await gardener.say(orchard, pollOf('Which spreads?', ['Honey', 'Butter', 'Jam'], 'several answers\n'));
	const second = await page.context().newPage();
	second.setDefaultTimeout(PATIENCE);
	try {
		await second.goto(base);
		await second.locator('input[type="password"], .messages, [data-app-shell]').first().waitFor().catch(() => {});
		if (await second.locator('input[type="password"]').count()) await signIn(second, 'beekeeper');
		await waitForAppShell(second);
		await go(second, orchard);
		for (const who of [page, second]) await pollBy(who, 'Which spreads?').waitFor();
		await loseLine(page);
		await pick(pollBy(page, 'Which cheese?'), 'Brie').click();
		await pick(pollBy(page, 'Which spreads?'), 'Honey').click();
		await sleep(300);
		await pick(pollBy(second, 'Which cheese?'), 'Feta').click();
		await pick(pollBy(second, 'Which spreads?'), 'Jam').click();
		await sleep(500);
		assert.deepEqual(await picked(pollBy(page, 'Which cheese?')), ['Feta'], 'the first window knows of the later press');
		await page.context().setOffline(false);
		await has(single, friend, '3');
		await has(several, friend, '1,3');
		for (const who of [page, second]) {
			// The server is done; each window hears of it in its own time, and then it stays so.
			await pollBy(who, 'Which spreads?').locator('.poll__choice.picked').nth(1).waitFor();
			await pollBy(who, 'Which cheese?').locator('.poll__choice.picked').filter({ hasText: 'Feta' }).waitFor();
			assert.deepEqual(await picked(pollBy(who, 'Which cheese?')), ['Feta']);
			assert.deepEqual(await picked(pollBy(who, 'Which spreads?')), ['Honey', 'Jam']);
		}
	} finally { await second.close(); }
});
await part('the server refuses by itself: a vote after the end, and new answers under votes', async () => {
	const answer = (who, name, messageId) => new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(`no ${name}`)), 20_000);
		who.socket.on(name, function heard(data) { if (data.messageId === messageId) { clearTimeout(timer); who.socket.off(name, heard); resolve(data); } });
	});
	const over = await gardener.say(orchard, pollOf('Who was first?', ['Ann', 'Ben'], 'ends: 2026-01-04T20:00Z\n'));
	const late = answer(miller, 'reaction-error', over);
	votes(miller, orchard, over, 1);
	assert.equal((await late).code, 'poll_over');
	await has(over, third, '');
	const text = pollOf('Which jam?', ['Plum', 'Fig']);
	const jam = await gardener.say(orchard, text);
	votes(miller, orchard, jam, 1);
	await has(jam, third, '1');
	gardener.socket.emit('join-channel', orchard);
	const swapped = answer(gardener, 'edit-error', jam);
	gardener.socket.emit('edit-message', { channelId: orchard, messageId: jam, newText: pollOf('Which jam?', ['Fig', 'Plum']) });
	assert.equal((await swapped).code, 'poll_locked');
	const asked = answer(gardener, 'message-edited', jam);
	gardener.socket.emit('edit-message', { channelId: orchard, messageId: jam, newText: text.replace('Which jam?', 'Which jam today?') });
	await asked;
});
await part('`/poll` beside a GIF opens the form, and never goes out as its caption', async () => {
	await go(page, orchard);
	const box = page.locator('textarea').last();
	await box.fill('/poll Who waves back?');
	await page.getByRole('button', { name: 'Add emoji' }).last().click();
	await page.getByRole('tab', { name: 'GIFs' }).click();
	await page.locator('.gif-item').first().click();
	await page.locator('#poll-question').waitFor();
	assert.equal(await page.locator('#poll-question').inputValue(), 'Who waves back?');
	await page.getByRole('button', { name: 'Cancel' }).click();
	const gif = page.locator('.messages .message').last();
	await gif.locator('img[src*="giphy"]').first().waitFor({ state: 'attached' });
	assert.doesNotMatch(await page.locator('.messages').first().innerText(), /\/poll/);
});
await part('a poll sent as a reply ends the reply', async () => {
	await go(page, orchard);
	await gardener.say(orchard, 'Who is hungry?');
	await menuOf(page, 'Who is hungry?', 'Reply');
	await page.locator('.reply-bar').waitFor();
	await page.getByRole('button', { name: 'Attach a file' }).first().click();
	await page.getByRole('menuitem', { name: 'Poll', exact: true }).click();
	await page.locator('#poll-question').fill('Jam or cake?');
	const fields = page.locator('.poll-form input.w-field');
	await fields.nth(1).fill('Jam');
	await fields.nth(2).fill('Cake');
	await page.getByRole('button', { name: 'Send poll' }).click();
	await pollBy(page, 'Jam or cake?').waitFor();
	assert.equal(await page.locator('.reply-bar').count(), 0);
});
await part('cancelled and opened again, the form has the question and the answers', async () => {
	await go(page, orchard);
	const openForm = async () => {
		await page.getByRole('button', { name: 'Attach a file' }).first().click();
		await page.getByRole('menuitem', { name: 'Poll', exact: true }).click();
		await page.locator('#poll-question').waitFor();
	};
	await openForm();
	await page.locator('#poll-question').fill('Many');
	const fields = page.locator('.poll-form input.w-field');
	await fields.nth(1).fill('Hands');
	await fields.nth(2).fill('Feet');
	await page.getByRole('button', { name: 'Send poll' }).click();
	await page.locator('.poll-form').getByText('this one reads like an answer or a setting').waitFor();
	await page.getByRole('button', { name: 'Cancel' }).click();
	await openForm();
	assert.deepEqual([await page.locator('#poll-question').inputValue(), await fields.nth(1).inputValue()], ['Many', 'Hands']);
	await page.locator('#poll-question').fill('');
	for (const n of [1, 2]) await fields.nth(n).fill('');
	await page.getByRole('button', { name: 'Cancel' }).click();
});
await part('a forwarded poll is a quote without votes', async () => {
	await go(page, orchard);
	await gardener.say(orchard, `Pass it on:\n${pollOf('Which nut?', ['Hazel', 'Walnut'])}`);
	await menuOf(page, 'Pass it on:', 'Forward');
	const dialog = page.getByRole('dialog', { name: 'Forward message' });
	await dialog.locator('.row').filter({ hasText: /garden(?!er)/ }).click();
	await dialog.getByRole('button', { name: 'Forward', exact: true }).click();
	await dialog.waitFor({ state: 'detached' });
	await go(page, chat);
	const copy = messageOf(page, 'Which nut?');
	await copy.locator('blockquote').getByText('Walnut').waitFor();
	assert.equal(await copy.locator('.poll, .poll-place').count(), 0);
	await copy.screenshot({ path: `${shots}/forwarded.jpg`, type: 'jpeg', quality: 70 });
});
await part('a post in an announcement room shows its poll below what it opens with, and a guest only reads it', async () => {
	const post = await gardener.say(news, `# The harvest\n\nWe start on Monday.\n\n## What happened\n\n${'The barn is full of apples. '.repeat(90)}\n\n## Vote\n\n${pollOf('Who brings the cart?', ['Nora', 'Emil'])}\n\n${pollOf('Who cooks?', ['Ada', 'Tom'])}`);
	await go(page, news);
	const poll = page.locator('.post .poll');
	await poll.filter({ hasText: 'Who brings the cart?' }).waitFor();
	assert.equal(await poll.count(), 1);
	await pick(poll, 'Emil').click();
	await has(post, friend, '2');
	await page.locator('.post').screenshot({ path: `${shots}/announcement.jpg`, type: 'jpeg', quality: 70 });
	await page.locator('.post').getByRole('button', { name: /Read it all/ }).click();
	const inReader = page.locator('.reader-document-body .poll').filter({ hasText: 'Who brings the cart?' });
	await page.locator('.reader-document-body .poll-place').first().scrollIntoViewIfNeeded();
	await inReader.waitFor();
	assert.doesNotMatch(await inReader.innerText(), /voted|Show results/);
	await page.screenshot({ path: `${shots}/reader.jpg`, type: 'jpeg', quality: 70 });

	const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
	await context.addInitScript(({ base, visitor }) => {
		const scope = encodeURIComponent(base);
		sessionStorage.setItem(`wabi_auth_token:${scope}`, visitor.accessToken);
		sessionStorage.setItem(`wabi_guest_stays_until:${scope}`, String(Date.now() + 600_000));
		sessionStorage.setItem(`wabi_temp_guest:${scope}`, '1');
		localStorage.setItem(`wabi_username:${scope}`, visitor.user.username);
		localStorage.setItem(`wabi_db_user_id:${scope}`, String(visitor.user.id));
		localStorage.setItem('wabi_has_logged_in', 'true');
	}, { base, visitor });
	const guest = await context.newPage();
	guest.setDefaultTimeout(PATIENCE);
	try {
		await guest.goto(base);
		await waitForAppShell(guest);
		await go(guest, news);
		await guest.locator('.post .poll').getByText('1 has voted').waitFor();
		assert.equal(await guest.locator('.post .poll__choice[aria-pressed]').count(), 0, 'a guest gets no buttons that the server refuses');
	} catch (error) {
		await guest.screenshot({ path: `${shots}/failed-guest.jpg`, type: 'jpeg', quality: 70 }).catch(() => {});
		throw error;
	} finally { await context.close(); }
});
await part('two polls in a post with a list between them: only the first takes votes', async () => {
	const post = await gardener.say(news, `# Two things\n\nFirst this:\n\n${pollOf('Which day?', ['Monday', 'Tuesday'])}\n\n- **Place**: the barn\n- **Food**: soup\n\nAnd this:\n\n${pollOf('Which soup?', ['Leek', 'Pea'])}\n\n## The rest\n\n${'We sweep the yard. '.repeat(150)}`);
	await go(page, news);
	const first = page.locator('.post .poll').filter({ hasText: 'Which day?' });
	const second = page.locator('.post .poll').filter({ hasText: 'Which soup?' });
	await pick(first, 'Tuesday').click();
	await has(post, friend, '2');
	await first.getByText('1 has voted').waitFor();
	assert.equal(await second.count(), 1);
	assert.equal(await second.locator('.poll__choice[aria-pressed]').count(), 0);
	assert.doesNotMatch(await second.innerText(), /voted/);
});
await part('a long message shows its poll below its first lines', async () => {
	const long = await gardener.say(orchard, `${'We dug over the beds by the wall. '.repeat(80)}\n\n${pollOf('Who waters them?', ['Ida', 'Otto'])}`);
	await go(page, orchard);
	const poll = page.locator('.long .poll').filter({ hasText: 'Who waters them?' });
	await poll.waitFor();
	await pick(poll, 'Ida').click();
	await has(long, friend, '1');
	await page.locator('.long').last().screenshot({ path: `${shots}/long-message.jpg`, type: 'jpeg', quality: 70 });
});
await part('the tray shows the card, and takes the vote', async () => {
	await page.locator('.stub').filter({ hasText: 'DMs' }).click();
	await page.locator('.dm-row').filter({ hasText: 'gardener' }).first().click();
	await page.locator('.dm-message-view').waitFor();
	await page.getByRole('button', { name: 'Expand Scratchpad' }).click();
	await page.getByRole('group', { name: 'Tray view' }).getByRole('button', { name: 'gardener' }).click();
	const poll = page.locator('.micro-dm .poll');
	await poll.waitFor();
	assert.equal(await page.locator('.micro-dm').getByText('Poll:').count(), 0);
	await pick(poll, 'Saturday').click();
	await poll.getByText('1 has voted').waitFor();
	await page.screenshot({ path: `${shots}/tray.jpg`, type: 'jpeg', quality: 70 });
	await page.getByRole('button', { name: 'Collapse Scratchpad' }).click().catch(() => {});
});

const late = await open({ viewport: { width: 1280, height: 900 } });
// Midnight is three seconds after whoever asks. So the poll below is open over it, more than once.
await late.addInitScript(() => {
	const setHours = Date.prototype.setHours;
	Date.prototype.setHours = function (...to) { return to[0] === 24 ? this.setTime(Date.now() + 3000) : setHours.apply(this, to); };
});
await part('a poll that is open over midnight ends on the screen, and takes no vote after that', async () => {
	await signIn(late, 'beekeeper');
	await go(late, orchard);
	await late.locator('.messages .message').first().waitFor();
	const soon = await gardener.say(orchard, pollOf('Who locks up?', ['Ruth', 'Paul'], `ends: ${new Date(Date.now() + 30_000).toISOString()}\n`));
	const poll = pollBy(late, 'Who locks up?');
	await pick(poll, 'Ruth').click();
	await has(soon, friend, '1');
	assert.equal(await poll.getByText(/^Ended/).count(), 0);
	await poll.getByText(/^Ended/).waitFor();
	assert.equal(await poll.locator('.poll__choice[aria-pressed]').count(), 0);
	await poll.locator('.poll__bar').first().waitFor();
	await menuOf(late, 'Who locks up?', 'Add reaction');
	await late.locator('.emoji-picker input[type="search"]').fill('keycap');
	await late.locator('.emoji-btn[title^="keycap: 2"]').first().click();
	await toast(late, "This poll has ended, so votes can't change any more.");
	await has(soon, friend, '1');
});
await part('/poll keeps its words when the form does not load', async () => {
	const weak = await open({ viewport: { width: 1280, height: 900 } });
	try {
		await signIn(weak, 'beekeeper');
		await go(weak, orchard);
		await weak.route(/PollForm\.svelte/, (route) => route.abort());
		const box = weak.locator('textarea').last();
		await box.fill('/poll Where do we meet?');
		await box.press('Enter');
		await weak.getByText(/The poll form did not load|Reload the page/).first().waitFor();
		assert.equal(await box.inputValue(), '/poll Where do we meet?');
	} finally { await weak.close(); }
});
await late.close();

await page.close();
await otherPage.close();
page = await open({ viewport: { width: 320, height: 900 } });
await signIn(page, 'miller');
await go(page, chat);
await part('phone width', async () => {
	await findPoll(page, 'When do we play tonight?');
	await card().evaluate((el) => {
		const scroller = el.closest('.messages');
		if (!scroller) return el.scrollIntoView({ block: 'start' });
		const er = el.getBoundingClientRect();
		const sr = scroller.getBoundingClientRect();
		scroller.scrollTop += er.top - sr.top - 64;
	});
	await page.screenshot({ path: `${shots}/phone-page.jpg`, type: 'jpeg', quality: 70 });
	await card().screenshot({ path: `${shots}/phone.jpg`, type: 'jpeg', quality: 70 });
	const box = await card().boundingBox();
	assert(box && box.width <= 320, `card is ${box?.width} wide`);
	assert(box.y >= 0, `card top is ${box.y}`);
});
await part('the form fits a phone', async () => {
	await page.evaluate((id) => { void import('/src/lib/polls/make.ts').then(({ openPollMaker }) => openPollMaker({ channelId: id })); }, chat);
	const form = page.locator('.poll-form');
	await form.waitFor();
	await page.screenshot({ path: `${shots}/form-phone.jpg`, type: 'jpeg', quality: 70, animations: 'disabled' });
	const edges = await form.evaluate((el) => [...el.querySelectorAll('input, select, button')].map((one) => one.getBoundingClientRect()).flatMap(({ left, right }) => [left, right]));
	assert(Math.min(...edges) >= 12 && Math.max(...edges) <= 308, `the fields go from ${Math.min(...edges)} to ${Math.max(...edges)}`);
	await page.getByRole('button', { name: 'Cancel' }).click();
});
await part('a long question and long answers fit 320 px, in Thai too', async () => {
	await api('/api/messages', owner.accessToken, { channel_id: chat, content: '```poll\nคำถามที่ยาวมากสำหรับจอแคบของโทรศัพท์เพื่อดูว่าข้อความไม่ล้นออกไป\n- คำตอบที่ยาวมากเช่นกันและต้องตัดบรรทัดได้โดยไม่ดันหน้าออกด้านข้าง\n- อีกคำตอบหนึ่งที่ยาวพอสมควรเหมือนกัน\n```' });
	await page.evaluate(() => localStorage.setItem('wabi_locale', 'th'));
	await page.reload();
	await waitForAppShell(page);
	await go(page, chat);
	const thai = await findPoll(page, 'คำถามที่ยาวมาก');
	await thai.evaluate((el) => el.scrollIntoView({ block: 'center' }));
	const box = await thai.boundingBox();
	assert(box && box.width <= 320, `thai card is ${box?.width} wide`);
	await thai.screenshot({ path: `${shots}/phone-thai.jpg`, type: 'jpeg', quality: 70 });
});
await part('the edge panel with a narrow chat', async () => {
	await page.setViewportSize({ width: 900, height: 800 });
	await page.evaluate(async () => {
		const layout = await import('/src/lib/layoutStoreRightPanel.ts');
		layout.openRightPanel?.('notes');
	}).catch(() => {});
	await findPoll(page, 'When do we play tonight?');
	const box = await card().boundingBox();
	assert(box && box.width <= 900, `panel card is ${box?.width} wide`);
});

for (const who of [gardener, beekeeper, miller]) who.socket.close();
assert.equal(errors.length, 0, errors.join('\n'));
await browser.close();
await vite.close();
await server.stop();
if (failed.length) {
	console.log(`failed: ${failed.join(', ')}`);
	process.exit(1);
}
console.log(`shots in ${shots}`);
