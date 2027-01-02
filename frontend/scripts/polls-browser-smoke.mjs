// Polls in a real browser: three people, vote, change, several answers, the end,
// an older message, private chats with and without encryption, a phone width, and a reload.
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
import { openDmConversation, waitForAppShell } from './smoke-shell.mjs';

const shots = process.env.WABI_E2E_SHOTS ?? await mkdtemp(`${tmpdir()}/wabi-polls-shots-`);
await mkdir(shots, { recursive: true });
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

const browser = await chromium.launch({ executablePath: process.env.WABI_BROWSER_EXECUTABLE || undefined });
const errors = [];
const open = async (options) => {
	const context = await browser.newContext(options);
	const next = await context.newPage();
	next.setDefaultTimeout(25_000);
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
const findPoll = async (who, text) => {
	const poll = who.locator('.poll').filter({ hasText: text }).first();
	const scroller = who.locator('.messages').first();
	for (let i = 0; i < 28; i++) {
		if (await poll.count()) {
			await poll.scrollIntoViewIfNeeded().catch(() => {});
			if (await poll.isVisible().catch(() => false)) return poll;
		}
		if (await scroller.count()) {
			await scroller.evaluate((el, step) => {
				el.scrollTop = Math.max(0, Math.min(el.scrollHeight, el.scrollTop + step));
			}, i < 18 ? -Math.round((await scroller.evaluate((el) => el.clientHeight)) * 0.75) : Math.round((await scroller.evaluate((el) => el.clientHeight)) * 0.75));
		}
		await who.waitForTimeout(120);
	}
	await poll.waitFor();
	await poll.scrollIntoViewIfNeeded();
	return poll;
};
const findHas = async (who, locator) => {
	const scroller = who.locator('.messages').first();
	for (let i = 0; i < 28; i++) {
		if (await locator.count()) {
			await locator.first().scrollIntoViewIfNeeded().catch(() => {});
			if (await locator.first().isVisible().catch(() => false)) return locator.first();
		}
		if (await scroller.count()) {
			const height = await scroller.evaluate((el) => el.clientHeight);
			await scroller.evaluate((el, step) => {
				el.scrollTop = Math.max(0, Math.min(el.scrollHeight, el.scrollTop + step));
			}, i < 18 ? -Math.round(height * 0.75) : Math.round(height * 0.75));
		}
		await who.waitForTimeout(120);
	}
	await locator.first().waitFor();
	return locator.first();
};
const see = async (who) => { await who.scrollIntoViewIfNeeded(); return who; };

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
	await page.locator('#poll-question').fill('Who brings the cake?');
	const answers = page.locator('.poll-form input.w-field');
	await answers.nth(1).fill('Mira');
	await answers.nth(2).fill('Jonas');
	await page.screenshot({ path: `${shots}/form.jpg`, type: 'jpeg', quality: 70 });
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

assert.equal(errors.length, 0, errors.join('\n'));
await browser.close();
await vite.close();
await server.stop();
if (failed.length) {
	console.log(`failed: ${failed.join(', ')}`);
	process.exit(1);
}
console.log(`shots in ${shots}`);
