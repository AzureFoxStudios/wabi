// A flow map written as text plays wherever Wabi shows text: a room, an announcement, a direct message,
// a group, the forum, the wiki, the Reader and notes, on a computer and on a phone. The app of this
// folder in a real browser, on an empty server.
//
//   node scripts/flow-cards-browser-smoke.mjs
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { chromium } from 'playwright';
import { io } from 'socket.io-client';
import { createServer } from './browser-check-setup.mjs';
import { emptyServer } from './disposable-server.mjs';
import { openDmConversation, openWorkspace, waitForAppShell } from './smoke-shell.mjs';

const shots = process.env.WABI_E2E_SHOTS ?? await mkdtemp(`${tmpdir()}/wabi-flow-cards-shots-`);
await mkdir(shots, { recursive: true });
const server = await emptyServer();
const proxy = Object.fromEntries(['/api', '/socket.io', '/uploads', '/health', '/readyz'].map((path) => [path, { target: server.origin, ws: path === '/socket.io' }]));
const vite = await createServer({ server: { host: '127.0.0.1', port: 0, proxy } });
await vite.listen();
const base = vite.resolvedUrls.local[0].replace(/\/$/, '');
const { FLOW_EXAMPLES } = await vite.ssrLoadModule('/src/lib/flow/examples.ts');
const textOf = (key) => FLOW_EXAMPLES.find((one) => one.key === key).text.trim();
const block = (source) => `\`\`\`flow\n${source}\n\`\`\``;

const failed = [];
/** One part of the check. When it fails the others still run, so one run tells all. */
const part = async (what, run) => {
	const start = Date.now();
	try { await run(); console.log(`ok  ${what} (${Math.round((Date.now() - start) / 1000)} s)`); } catch (error) {
		failed.push(what);
		console.log(`not ok  ${what}\n${error.stack}`);
		await page.screenshot({ path: `${shots}/failed-${failed.length}.jpg`, type: 'jpeg', quality: 70 }).catch(() => {});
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
const idOf = (made) => made.channelId ?? made.channel_id ?? made.id ?? made.channel?.id;
const make = async (name, channel_type) => idOf(await api('/api/channels', owner.accessToken, { name, channel_type }));
const rooms = { chat: await make('garden', 'text'), news: await make('news', 'announcement'), forum: await make('almanac', 'forum'), wiki: await make('handbook', 'wiki'), riddles: await make('riddles', 'text') };
const say = (channel_id, content) => api('/api/messages', owner.accessToken, { channel_id, content });

// The people of a private chat, over the wire.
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
rooms.dm = (await dmMade).channelId;
const requestId = randomUUID();
const groupMade = one.next('group-operation-result', (result) => result.requestId === requestId);
one.socket.emit('create-group', { requestId, groupName: 'Night market', userIds: [`user-${friend.user.id}`] });
rooms.group = (await groupMade).channelId;
for (const id of [rooms.dm, rooms.group]) {
	for (const account of [owner, friend]) await api(`/api/e2ee/channels/${id}/allow-server-readable`, account.accessToken);
	const clientMessageId = randomUUID();
	const accepted = other.next('message-accepted', (receipt) => receipt.clientMessageId === clientMessageId);
	other.socket.emit('message', { channelId: id, clientMessageId, text: `Would this work?\n${block(textOf(id === rooms.dm ? 'small' : 'club'))}`, type: 'text' });
	await accepted;
}
one.socket.close();
other.socket.close();

for (let i = 0; i < 14; i++) await say(rooms.chat, `A line about the garden, number ${i + 1}.`);
await say(rooms.chat, `This is how the rain barrel works.\n${block(textOf('small'))}\nWhat would you change?`);
await say(rooms.chat, `And the noodle stall, with everything:\n${block(textOf('stall'))}`);
await say(rooms.chat, `This one has a mistake.\n${block('title: Broken\nRain -> Barrel: 2 water\nthis is no line\nBarrel -> Garden')}`);
await say(rooms.chat, 'The last line of the evening.');
await say(rooms.news, `**The cash box has a map**\nSee where the money goes, and try it with other fees.\n\n${block(textOf('club'))}`);
const thread = await api(`/api/forum/${rooms.forum}/threads`, owner.accessToken, { title: 'Is the bar too slow?', body: `I think it fills too slowly.\n\n${block(textOf('fight'))}\n\nWhat do you say?` });
const wikiPage = await api(`/api/wiki/${rooms.wiki}/pages`, owner.accessToken, { title: 'The noodle stall', slug: '', body: `# The noodle stall\n\nWhat brings coins, and what they are for.\n\n${block(textOf('stall'))}\n\n## Where to go on\n\nThe rest of the page.` });
const hidden = `Who waters the garden? ||${block(textOf('small'))}||`;
await say(rooms.riddles, hidden);
const riddlePage = await api(`/api/wiki/${rooms.wiki}/pages`, owner.accessToken, { title: 'A riddle', slug: '', body: hidden });

const browser = await chromium.launch({ executablePath: process.env.WABI_BROWSER_EXECUTABLE || undefined });
const errors = [];
const open = async (options) => {
	const context = await browser.newContext(options);
	await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base });
	const page = await context.newPage();
	page.setDefaultTimeout(20_000);
	page.on('pageerror', (error) => errors.push(error.message));
	return page;
};
let page = await open({ viewport: { width: 1280, height: 900 } });
const signIn = async () => {
	await page.goto(base);
	await page.locator('input[autocomplete="username"]').first().fill('gardener');
	await page.locator('input[type="password"]').first().fill(password);
	await page.keyboard.press('Enter');
	await waitForAppShell(page);
};
const go = (id) => page.evaluate(async (id) => (await import('/src/lib/channelNavigation.ts')).openChannel(id), id);
const goTo = (ref) => page.evaluate(async (ref) => (await import('/src/lib/navigateToRef.ts')).navigateToRef(ref), ref);
const theme = (id) => page.evaluate(async (id) => {
	const { applyTheme } = await import('/src/lib/theme/themeManager.ts');
	applyTheme((await import('/src/lib/theme/themes.ts')).getThemeById(id));
}, id);
/** A room that has just opened draws its messages anew once they are all there. */
const toTop = async (map) => {
	for (let tries = 0; ; tries++) {
		try {
			await map.locator('.flow').waitFor();
			await page.waitForTimeout(300);
			return await map.evaluate((node) => node.scrollIntoView({ block: 'start' }), null, { timeout: 5000 });
		} catch (error) { if (tries > 3) throw error; }
	}
};
const picture = async (name, target) => {
	if (target) await target.scrollIntoViewIfNeeded();
	await page.waitForTimeout(900);
	await page.screenshot({ path: `${shots}/${name}.jpg`, type: 'jpeg', quality: 72, timeout: 60_000 });
};
/** Nothing hangs over the side, and the words around the map did not dress it up. */
const fits = async (map, where) => {
	await map.locator('.flow').first().waitFor();
	const found = await map.evaluate(async (place) => {
		const app = place.querySelector('.flow');
		const box = place.getBoundingClientRect();
		const outside = [...app.querySelectorAll('*')].filter((node) => !node.matches('button.visit')).filter((node) => { const r = node.getBoundingClientRect(); return r.width && (r.left < box.left - 1 || r.right > box.right + 1); }).map((node) => node.className?.baseVal ?? node.className ?? node.tagName).slice(0, 5);
		return { width: Math.round(box.width), page: document.documentElement.scrollWidth - innerWidth, outside };
	});
	assert.ok(found.page <= 1, `${where}: the page stays as wide as the screen`);
	assert.deepEqual(found.outside, [], `${where}: nothing hangs over the side`);
	return found.width;
};
const LOOK = ['font-family', 'font-size', 'font-weight', 'font-style', 'line-height', 'letter-spacing', 'text-transform', 'text-align', 'color', 'background-color', 'display', 'margin', 'padding', 'border-top-width', 'border-top-color', 'border-radius', 'list-style-type', 'white-space', 'text-wrap', 'max-width', 'hyphens', 'overflow-wrap'];
/** The same map outside of any text, at the same width: every element has to look the same there. */
const sameAsAlone = async (map, where) => {
	const differs = await map.evaluate(async (place, LOOK) => {
		const pre = place.previousElementSibling;
		const [{ mount, unmount }, { default: FlowCard }] = await Promise.all([import('/@id/svelte').catch(() => import('/node_modules/svelte/src/index-client.js')), import('/src/lib/flow/FlowCard.svelte')]);
		const mode = place.querySelector('.flow--page') ? 'page' : 'card';
		const alone = document.createElement('div');
		const inside = getComputedStyle(place);
		alone.style.cssText = `position:fixed;left:0;top:0;width:${place.clientWidth}px;visibility:hidden;${['--w-bg', '--w-bg2', '--w-text', '--w-mute', '--w-faint', '--w-line', '--w-line-strong', '--w-raise', '--w-lift', '--w-sink', '--w-accent'].map((name) => `${name}:${inside.getPropertyValue(name)}`).join(';')}`;
		document.body.append(alone);
		const app = mount(FlowCard, { target: alone, props: { source: (pre.querySelector('code') ?? pre).textContent, mode } });
		await new Promise((resolve) => setTimeout(resolve, 800));
		const looks = (root) => {
			const map = new Map();
			for (const node of root.querySelectorAll('.flow, .flow *')) {
				// The other one does not play, so its dots are elsewhere, and the mouse is not over it.
				if (node.closest('.w-ibtn, .w-icon, .tick') || node.matches('svg g > .tok')) continue;
				const name = `${node.tagName} ${[...node.classList].filter((one) => !/^(svelte-|is-)/.test(one)).join('.')} < ${node.parentElement.tagName} ${[...node.parentElement.classList].filter((one) => !/^(svelte-|is-)/.test(one)).join('.')}`;
				if (map.has(name)) continue;
				const style = getComputedStyle(node);
				map.set(name, Object.fromEntries(LOOK.map((key) => [key, style.getPropertyValue(key)])));
			}
			return map;
		};
		const here = looks(place);
		const there = looks(alone);
		await unmount(app);
		alone.remove();
		const found = [];
		for (const [name, style] of there) for (const key of LOOK) if (here.has(name) && here.get(name)[key] !== style[key]) found.push(`${name}: ${key} ${here.get(name)[key]} instead of ${style[key]}`);
		return found;
	}, LOOK);
	assert.deepEqual(differs.slice(0, 24), [], `${where}: ${differs.length} things look different inside the text`);
};
const clock = (map) => map.locator('.playbar').first().innerText();

try {
	await signIn();

	await part('a room: words first, a sketch in place of the map, and the player once it is near', async () => {
		await page.route('**/src/lib/flow/FlowCard.svelte*', async (route) => { await new Promise((resolve) => setTimeout(resolve, 1500)); await route.continue().catch(() => {}); });
		await go(rooms.chat);
		await page.locator('.chat-container').getByText('The last line of the evening.').waitFor();
		const sketch = page.locator('.chat-container .flow-sketch').last();
		await sketch.waitFor();
		await sketch.scrollIntoViewIfNeeded();
		await picture('room-sketch');
		await page.unroute('**/src/lib/flow/FlowCard.svelte*');
		const maps = page.locator('.chat-container .flow-place');
		assert.equal(await maps.count(), 3);
		assert.equal(await page.locator('.chat-container pre.language-flow:visible').count(), 0, 'the lines of the map are out of sight');
		const small = maps.nth(0);
		await small.scrollIntoViewIfNeeded();
		await small.locator('.flow').waitFor();
		assert.equal(await page.locator('.chat-container .message-more').count(), 0, 'no map is folded');
		await fits(small, 'the rain barrel in a room');
		await picture('room-small', small);
	});
	await part('it plays by itself, stops, goes to any moment, and tries out other numbers', async () => {
		const map = page.locator('.chat-container .flow-place').nth(1);
		await map.scrollIntoViewIfNeeded();
		await map.locator('.flow').waitFor();
		await map.evaluate((node) => node.scrollIntoView({ block: 'start' }));
		await page.waitForTimeout(600);
		const before = await clock(map);
		await page.waitForTimeout(2500);
		assert.notEqual(await clock(map), before, 'the clock goes on');
		await fits(map, 'the noodle stall in a room');
		await sameAsAlone(map, 'a room');
		await map.locator('.playbar button').first().click();
		await page.waitForTimeout(200);
		const still = await clock(map);
		await page.waitForTimeout(1200);
		assert.equal(await clock(map), still, 'it stands still');
		await map.locator('.slider').focus();
		await page.keyboard.press('End');
		assert.notEqual(await clock(map), still);
		await picture('room-stall', map);
		for (const name of ['One day', 'One visit', 'Chart', 'Kinds of player']) {
			await map.getByRole('button', { name, exact: true }).click();
			await fits(map, name);
			await picture(`room-stall-${name.toLowerCase().replaceAll(' ', '-')}`);
		}
	});
	await part('it opens big, and closes again with Escape', async () => {
		const map = page.locator('.chat-container .flow-place').nth(1);
		await map.getByRole('button', { name: 'Chart', exact: true }).click();
		await map.getByRole('button', { name: 'Try other numbers' }).click();
		await map.locator('.try').waitFor();
		await map.getByRole('button', { name: 'Open big' }).click();
		const dialog = page.getByRole('dialog', { name: 'The noodle stall' });
		await dialog.locator('.flow--page').waitFor();
		await picture('big');
		await page.keyboard.press('Escape');
		await dialog.waitFor({ state: 'detached' });
		await map.locator('.flow--card').waitFor();
		assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-label')), 'Open big', 'back where one came from');
		assert.equal(await map.getByRole('button', { name: 'Chart', exact: true }).getAttribute('aria-pressed'), 'true', 'the view is the same');
		assert.ok(await map.locator('.try').isVisible(), 'and what was open is open');
		await map.getByRole('button', { name: 'Try other numbers' }).click();
		await map.getByRole('button', { name: 'Flow map', exact: true }).click();
	});
	await part('a line it cannot read is named, and the rest still plays', async () => {
		const map = page.locator('.chat-container .flow-place').nth(2);
		await map.scrollIntoViewIfNeeded();
		await map.locator('.flow').waitFor();
		await map.locator('.mistakes summary').click();
		await map.getByText('this is no line').waitFor();
		await picture('room-mistake', map);
	});
	await part('copying it gives the text back', async () => {
		const map = page.locator('.chat-container .flow-place').nth(0);
		await map.scrollIntoViewIfNeeded();
		await map.getByRole('button', { name: /^Copy/ }).click();
		assert.equal(await page.evaluate(() => navigator.clipboard.readText()), block(textOf('small')));
		// On plain http a browser has no clipboard to write to.
		await page.evaluate(() => navigator.clipboard.writeText('something else'));
		await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined }));
		await map.getByRole('button', { name: /^Cop/ }).click();
		await map.getByRole('button', { name: 'Copied' }).waitFor();
		assert.match(await page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? ''), /^Cop/);
		await page.evaluate(() => delete navigator.clipboard);
		assert.equal(await page.evaluate(() => navigator.clipboard.readText()), block(textOf('small')), 'and it is copied all the same');
	});

	for (const [where, visit, inside] of [
		['a room', () => go(rooms.riddles), '.chat-container'],
		['a page', () => goTo({ kind: 'wiki_page', pageId: riddlePage.pageId ?? riddlePage.page?.pageId, channelId: rooms.wiki }), '.wiki-prose']
	]) await part(`${where}: a map under hidden words is drawn once they are open, and what is pressed in it stays with it`, async () => {
		await visit();
		const cover = page.locator(`${inside} .spoiler`).last(), map = page.locator(`${inside} .flow-place`);
		await cover.waitFor();
		await page.waitForTimeout(1200);
		assert.equal(await map.count(), 0, 'nothing of it is drawn');
		await picture(`hidden-${where.replace(' ', '-')}`);
		await cover.click();
		await map.locator('.flow').waitFor();
		await fits(map, where);
		await map.locator('.slider').click();
		await map.locator('.playbar').click({ position: { x: 2, y: 2 } });
		await page.waitForTimeout(400);
		assert.ok(await map.locator('.flow').isVisible(), 'it is still there');
		await picture(`opened-${where.replace(' ', '-')}`, map);
	});

	/** Every place, one after the other. */
	const places = {
		announcement: async () => { await go(rooms.news); return page.locator('.chat-container .flow-place').last(); },
		dm: async () => { await openDmConversation(page, rooms.dm); return page.locator('.dm-conversation .flow-place').last(); },
		group: async () => { await openDmConversation(page, rooms.group); return page.locator('.dm-conversation .flow-place').last(); },
		forum: async () => { await goTo({ kind: 'forum_post', postId: thread.post_id ?? thread.postId ?? thread.thread?.post_id, channelId: rooms.forum }); return page.locator('.forum-rich-body .flow-place').last(); },
		wiki: async () => { await goTo({ kind: 'wiki_page', pageId: wikiPage.pageId ?? wikiPage.page?.pageId, channelId: rooms.wiki }); return page.locator('.wiki-prose .flow-place').last(); },
		reader: async () => {
			await page.evaluate(async (text) => (await import('/src/lib/readerWorkspace.ts')).openReaderDocument('How the bar fills', text, 'markdown', 'chat', undefined, 'flow-check'), `# How the bar fills\n\nSome words before it.\n\n${block(textOf('fight'))}\n\n## After it\n\nSome words behind it.`);
			return page.locator('.reader-document-body .flow-place').last();
		}
	};
	for (const [name, visit] of Object.entries(places)) await part(`${name}: the map plays, fits and looks the same`, async () => {
		const map = await visit();
		await toTop(map);
		await fits(map, name);
		await sameAsAlone(map, name);
		await picture(name);
		await theme('light');
		await picture(`${name}-light`);
		await theme('dark');
	});
	await part('the Reader keeps its outline and its search to the words', async () => {
		const reader = page.locator('.reader-document-body');
		assert.equal(await reader.locator('.flow-place .reader-code-copy, .flow-place [data-reader-search]').count(), 0);
		const outline = await page.locator('.reader-sidebar').innerText().catch(() => '');
		if (outline) assert.ok(!outline.includes('Barbarian'), 'the title of the map is no chapter');
	});

	await part('a note shows it in the reading view', async () => {
		await openWorkspace(page, { view: 'notes', label: 'Notes' });
		const center = page.locator('.chat-surface .notes-workspace');
		await center.waitFor();
		await page.locator('.stage-bar').getByRole('button', { name: 'New note', exact: true }).click();
		const text = center.getByRole('textbox', { name: 'Note text', exact: true });
		await text.click();
		await page.evaluate((words) => navigator.clipboard.writeText(words), `How the box fills:\n\n${block(textOf('club'))}\n\nThe end.`);
		await page.keyboard.press('Control+V');
		await center.getByRole('button', { name: /Read|Reading/ }).first().click();
		const map = center.locator('.note-read .flow-place');
		await map.waitFor();
		await fits(map, 'a note');
		await sameAsAlone(map, 'a note');
		await picture('note', map);
	});

	await page.context().close();
	page = await open({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
	await signIn();
	await part('phone, a room', async () => {
		await go(rooms.chat);
		for (const [i, name] of [[0, 'small'], [1, 'stall']]) {
			const map = page.locator('.chat-container .flow-place').nth(i);
			await map.scrollIntoViewIfNeeded();
			console.log('phone', name, await fits(map, `phone, ${name}`));
			await map.evaluate((node) => node.scrollIntoView({ block: 'start' }));
			await picture(`phone-${name}`);
		}
	});
	for (const [name, visit] of Object.entries(places)) await part(`phone, ${name}`, async () => {
		const map = await visit();
		await toTop(map);
		await fits(map, `phone, ${name}`);
		await picture(`phone-${name}`);
	});

	for (const [who, options] of [['the device', { reducedMotion: 'reduce' }], ['the switch in Wabi', {}]]) {
		await page.context().close();
		page = await open({ viewport: { width: 1280, height: 900 }, ...options });
		await signIn();
		if (who !== 'the device') {
			await page.evaluate(() => localStorage.setItem('accessibilitySettings', JSON.stringify({ reducedMotion: true })));
			await page.reload();
			await waitForAppShell(page);
		}
		await part(`with less motion asked for by ${who} it waits until somebody presses play`, async () => {
			await go(rooms.chat);
			const map = page.locator('.chat-container .flow-place').nth(0);
			await map.scrollIntoViewIfNeeded();
			await map.locator('.flow').waitFor();
			const before = await clock(map);
			await page.waitForTimeout(1500);
			assert.equal(await clock(map), before);
			await map.locator('.playbar button').first().click();
			await page.waitForTimeout(2500);
			assert.notEqual(await clock(map), before);
		});
	}

	assert.deepEqual(errors, [], 'no errors in the page');
	assert.deepEqual(failed, [], 'every part passes');
} finally {
	console.log(shots);
	await browser.close();
	await vite.close();
	await server.stop();
}
process.exit(0);
