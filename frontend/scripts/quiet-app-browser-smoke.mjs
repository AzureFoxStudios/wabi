// What the open app asks the server for by itself while nobody touches it. On a weak line every one of those
// requests is in the way of a message, and on a phone each wakes the radio. So nothing asks by the clock for what
// the server says by itself: a page looks once more a minute after it opened, and then every ten minutes. Only the
// Workroom looks every minute, because nobody announces who is at work.
// It starts an empty server of its own and opens the same app in several places at once.
// MINUTES=10 looks for that long and prints everything that was asked; without it a little over two minutes.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { io } from 'socket.io-client';
import { chromium } from 'playwright';
import { emptyServer } from './disposable-server.mjs';
import { view } from './project-view.mjs';
import { openDmConversation, openRoom, openSettings, openWorkspace, WORKSPACES, waitForAppShell } from './smoke-shell.mjs';

const MINUTES = Number(process.env.MINUTES ?? 2.2);
/** Long enough for everything that opening a place brings along, also for what waits for a quiet moment. */
const SETTLE_MS = 45_000;
const server = await emptyServer();
const base = server.origin;
const api = async (path, token, body, method = body ? 'POST' : 'GET') => {
	for (;;) {
		const response = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body && JSON.stringify(body) });
		if (response.status === 429) { await new Promise((done) => setTimeout(done, 1500)); continue; }
		const data = await response.json().catch(() => null);
		assert(response.ok, `${path}: ${response.status} ${JSON.stringify(data)}`);
		return data;
	}
};
const password = randomUUID();
const people = {};
for (const name of ['mina', 'tomas', 'aya']) people[name] = await api('/api/auth/register', null, { username: name, handle: name, password });
const token = people.mina.accessToken;
const make = async (name, channel_type) => { const made = await api('/api/channels', token, { name, channel_type }); return made.channelId ?? made.channel_id ?? made.id ?? made.channel?.id; };
const rooms = { chat: await make('garden', 'text'), forum: await make('almanac', 'forum'), wiki: await make('handbook', 'wiki'), gallery: await make('pictures', 'gallery'), project: await make('Market stall', 'planning') };
for (let n = 1; n <= 40; n++) await api('/api/messages', token, { channel_id: rooms.chat, content: `A line about the garden, number ${n}.` });
for (let n = 1; n <= 20; n++) await api(`/api/projects/${rooms.project}/tasks`, token, { operationId: randomUUID(), title: `Thing ${n}`, status: n % 3 ? 'done' : 'todo', priority: 'medium', description: 'What has to be done' });
await api(`/api/forum/${rooms.forum}/threads`, token, { title: 'Is the bar too slow?', body: 'I think it fills too slowly.' });
await api(`/api/wiki/${rooms.wiki}/pages`, token, { title: 'The noodle stall', slug: '', body: 'What brings coins, and what they are for.' });

// A private chat and a group are made over the live connection.
const connect = async (account) => {
	const socket = io(base, { reconnection: false, transports: ['websocket'], auth: { token: account.accessToken } });
	const next = (name, fits = () => true) => new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(`no ${name}`)), 20_000);
		socket.on(name, function heard(data) { if (fits(data)) { clearTimeout(timer); socket.off(name, heard); resolve(data); } });
	});
	const ready = next('init');
	socket.on('connect', () => socket.emit('join', account.user.username));
	await ready;
	return { socket, next };
};
await api('/api/friends/requests', token, { user_id: people.tomas.user.id });
const { incoming } = await api('/api/friends', people.tomas.accessToken);
await api(`/api/friends/requests/${incoming[0].id}/accept`, people.tomas.accessToken, {}, 'POST');
const one = await connect(people.mina);
const dmMade = one.next('dm-created');
one.socket.emit('create-dm', { targetUserId: `user-${people.tomas.user.id}` });
rooms.dm = (await dmMade).channelId;
const requestId = randomUUID(), groupMade = one.next('group-operation-result', (result) => result.requestId === requestId);
one.socket.emit('create-group', { requestId, groupName: 'Night market', userIds: [`user-${people.tomas.user.id}`] });
rooms.group = (await groupMade).channelId;
one.socket.close();

const browser = await chromium.launch({ executablePath: process.env.WABI_BROWSER_EXECUTABLE || undefined });
const project = async (page) => {
	const tabs = page.locator('.project-tabs');
	for (let tries = 0; tries < 6 && !(await tabs.isVisible()); tries++) {
		await page.locator('.channel-sidebar-container').getByText('Market stall', { exact: true }).filter({ visible: true }).first().click();
		await tabs.waitFor({ timeout: 5000 }).catch(() => {});
	}
	await tabs.waitFor();
};
const places = {
	'a room': (page) => openRoom(page, 'garden'),
	'a room, as a guest would have it: a member without rights': Object.assign((page) => openRoom(page, 'garden'), { who: 'tomas' }),
	'a room, in the background': Object.assign((page) => openRoom(page, 'garden'), { hidden: true }),
	'a private chat': (page) => openDmConversation(page, rooms.dm),
	'a group': (page) => openDmConversation(page, rooms.group),
	'a forum': (page) => openRoom(page, 'almanac'),
	'a wiki': (page) => openRoom(page, 'handbook'),
	'a gallery': (page) => openRoom(page, 'pictures'),
	'a project: the board': project,
	'a project: Catch up': async (page) => { await project(page); await view(page, 'Catch up'); },
	'a project: Workroom': async (page) => { await project(page); await view(page, 'Workroom'); },
	'My Planner': (page) => openWorkspace(page, WORKSPACES.planner),
	'the whiteboard': (page) => openWorkspace(page, WORKSPACES.whiteboard),
	'Settings': (page) => openSettings(page, 'Appearance')
};
const only = process.env.ONLY;
const errors = [], problems = [];
/** One name for the same question about different things. */
const named = (address) => { const url = new URL(address); return url.pathname.replace(/\/(ch|dm|group|task|page|thread)_?[\w-]{4,}(?=\/|$)/g, '/…').replace(/\/\d+(?=\/|$)/g, '/…') + (url.search ? `?${[...url.searchParams.keys()].join('&')}` : ''); };

async function look(name, go) {
	const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
	const page = await context.newPage();
	page.setDefaultTimeout(30_000);
	page.on('pageerror', (error) => errors.push(`${name}: ${error.message}`));
	await page.goto(base);
	await page.locator('input[autocomplete="username"]').first().fill(go.who ?? 'mina', { timeout: 60_000 });
	await page.locator('input[type="password"]').first().fill(password);
	await page.keyboard.press('Enter');
	await waitForAppShell(page);
	await go(page);
	if (go.hidden) await page.evaluate(() => { Object.defineProperty(document, 'visibilityState', { get: () => 'hidden' }); Object.defineProperty(document, 'hidden', { get: () => true }); document.dispatchEvent(new Event('visibilitychange')); });
	await page.mouse.move(700, 5);
	await page.waitForTimeout(SETTLE_MS);

	const asked = new Map(), requests = new Map(), live = { in: 0, out: 0, inBytes: 0, outBytes: 0, names: {} };
	const line = await context.newCDPSession(page);
	line.on('Network.requestWillBeSent', ({ requestId, request }) => { if (request.url.startsWith('http')) requests.set(requestId, { name: `${request.method} ${named(request.url)}`, sent: 400 + (request.postData?.length ?? 0), at: Date.now() }); });
	line.on('Network.loadingFinished', ({ requestId, encodedDataLength }) => { const one = requests.get(requestId); if (one) one.bytes = encodedDataLength; });
	const word = (data) => /^4[23]\d*(?:-)?\["([^"]+)"/.exec(data)?.[1] ?? (/^[23]$/.test(data) ? 'heartbeat' : data.slice(0, 20));
	line.on('Network.webSocketFrameReceived', ({ response }) => { live.in++; live.inBytes += response.payloadData.length; live.names[`< ${word(response.payloadData)}`] = (live.names[`< ${word(response.payloadData)}`] ?? 0) + 1; });
	line.on('Network.webSocketFrameSent', ({ response }) => { live.out++; live.outBytes += response.payloadData.length; live.names[`> ${word(response.payloadData)}`] = (live.names[`> ${word(response.payloadData)}`] ?? 0) + 1; });
	await line.send('Network.enable');
	const began = Date.now();
	await page.waitForTimeout(MINUTES * 60_000);
	for (const { name, bytes = 0, sent, at } of requests.values()) {
		const one = asked.get(name) ?? { times: 0, bytes: 0, sent: 0, when: [] };
		one.times++; one.bytes += bytes; one.sent += sent; one.when.push(Math.round((at - began) / 1000));
		asked.set(name, one);
	}
	const rows = [...asked].sort((a, b) => b[1].bytes + b[1].sent - a[1].bytes - a[1].sent);
	const total = rows.reduce((sum, [, one]) => sum + one.bytes + one.sent, 0);
	const times = rows.reduce((sum, [, one]) => sum + one.times, 0);
	console.log(`\n${name}: ${times} requests, ${(total / 1000).toFixed(1)} kB; live connection ${live.in + live.out} words, ${((live.inBytes + live.outBytes) / 1000).toFixed(1)} kB ${JSON.stringify(live.names)}`);
	for (const [what, { times, bytes, sent, when }] of rows) console.log(`   ${times} x ${what}: ${(bytes / 1000).toFixed(1)} kB here, ${(sent / 1000).toFixed(1)} kB there, after ${when.slice(0, 8).join(', ')}${when.length > 8 ? ', …' : ''} s`);
	const often = name.includes('Workroom') ? Math.ceil(MINUTES) : 1 + Math.floor(MINUTES / 10);
	for (const [what, { times }] of rows) if (times > often) problems.push(`${name}: ${what} ${times} times in ${MINUTES} minutes`);
	await context.close();
}

try {
	const all = Object.entries(places).filter(([name]) => !only || name.includes(only));
	// Side by side, so that ten minutes stay ten minutes. They start one after the other.
	await Promise.all(all.map(async ([name, go], at) => {
		await new Promise((done) => setTimeout(done, at * 2500));
		await look(name, go).catch((error) => problems.push(`${name}: ${error.message}`));
	}));
	assert.deepEqual(errors, []);
	assert.deepEqual(problems, []);
	console.log('\nall fine: nothing asks by the clock that the server would say by itself');
} catch (error) {
	console.error(error.message);
	process.exitCode = 1;
} finally {
	await browser.close();
	await server.stop();
}
