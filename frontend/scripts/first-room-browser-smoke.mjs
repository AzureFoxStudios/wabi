// The small room somebody writes in right after an invitation, while the app is still on its way
// (src/lib/firstRoom), with the production build that the server itself serves. A line between browser and
// server keeps files back, or loses an answer after the server has done what it was asked:
// - the last messages and a field are there while not one file of the app is;
// - a message whose answer got lost is in the room once, and once on the screen. Chrome sends it again by itself then,
//   without a word to the page, so this needs a server that knows a repeated message (message_repeats.rs);
// - the app takes over without a reload, not in the middle of a word, and has the words that were not sent yet;
// - a line that breaks while the app takes over loses nothing and doubles nothing;
// - whoever closes the page while a message is on its way finds it in the app, which sends it, once;
// - a file of the app that is lost for good: a new start, but only once nothing typed would be forgotten;
// Needs `STATIC_BUILD=1 npm run build` before the server is built. Made-up accounts only.
import assert from 'node:assert/strict';
import http from 'node:http';
import { chromium, devices } from 'playwright';
import { emptyServer } from './disposable-server.mjs';

const PASSWORD = 'Local-fixture-only-3200!';
const server = await emptyServer({ env: { WABI_RATE_LIMIT_RPS: '200', WABI_RATE_LIMIT_BURST: '400' } });
const api = async (path, { token, body, method = body ? 'POST' : 'GET' } = {}) => {
	const response = await fetch(`${server.origin}/api${path}`, { method, headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) }, body: body && JSON.stringify(body) });
	assert.ok(response.ok, `${path}: ${response.status}`);
	return response.json();
};

/** 'all' keeps a file back, 'cut' breaks the connection at once, 'deaf' lets the server do it and breaks off without an answer, 'silent' lets it do it and never says anything, 'gone' has no such file. */
let trouble = () => undefined;
const waiting = new Set();
const letGo = () => { trouble = () => undefined; for (const go of waiting) go(); waiting.clear(); };
const sockets = new Set();
/** When a message reached the line. More of them than the page has asked for: the browser repeated one by itself. */
const arrivals = [];
const line = http.createServer((request, response) => {
	const { hostname, port, pathname } = new URL(request.url, server.origin);
	const kind = trouble(pathname, request.method);
	if (pathname === '/api/messages' && request.method === 'POST') arrivals.push(Date.now());
	if (kind === 'cut') return void response.destroy();
	if (kind === 'gone') return void response.writeHead(404).end();
	if (kind === 'refuse') return void response.writeHead(400, { 'Content-Type': 'application/json' }).end('{"error":"Made up for this check"}');
	const on = http.request({ hostname, port, path: request.url, method: request.method, headers: request.headers }, async (answer) => {
		if (kind === 'all') await new Promise((go) => waiting.add(go));
		if (kind === 'silent') return void await answer.toArray();
		if (kind === 'deaf') { await answer.toArray(); return void response.destroy(); }
		response.writeHead(answer.statusCode, answer.headers);
		answer.pipe(response);
	});
	on.on('error', () => response.destroy());
	request.pipe(on);
});
line.on('upgrade', (request, socket, head) => {
	if (trouble(new URL(request.url, server.origin).pathname, 'LIVE') === 'cut') return void socket.destroy();
	const { hostname, port } = new URL(server.origin);
	const on = http.request({ hostname, port, path: request.url, headers: request.headers }).on('upgrade', (answer, other, first) => {
		socket.write(`HTTP/1.1 101 Switching Protocols\r\n${Object.entries(answer.headers).map(([name, value]) => `${name}: ${value}`).join('\r\n')}\r\n\r\n`);
		socket.write(first); other.write(head);
		for (const one of [socket, other]) { sockets.add(one); one.on('error', () => {}); one.on('close', () => { socket.destroy(); other.destroy(); sockets.delete(one); }); }
		other.pipe(socket).pipe(other);
	});
	on.on('error', () => socket.destroy()).on('response', () => socket.destroy()).end();
});
await new Promise((resolve) => line.listen(0, '127.0.0.1', resolve));

const home = `192.168.1.23:${line.address().port}`; // plain http in a home network, where these links lead
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/proxy/i.test(name)));
const browser = await chromium.launch({ env, executablePath: process.env.WABI_SMOKE_CHROMIUM_PATH || undefined, args: ['--no-proxy-server', '--host-resolver-rules=MAP 192.168.1.23 127.0.0.1'] });
const until = async (what, holds) => { for (let wait = 0; !await holds(); wait++) { assert.ok(wait < 300, what); await new Promise((resolve) => setTimeout(resolve, 100)); } };
const picture = async (page, name) => { if (process.env.WABI_SMOKE_SCREENSHOTS) await page.screenshot({ path: `${process.env.WABI_SMOKE_SCREENSHOTS}/${name}.png` }); };

try {
	const owner = (await api('/auth/register', { body: { username: 'Ben', password: PASSWORD, communityName: 'Kitchen table' } })).accessToken;
	const general = (await api('/channels', { token: owner })).channels.find(({ name, channel_type }) => channel_type === 'text' && name === 'general')
		?? await api('/channels', { token: owner, body: { name: 'general', channel_type: 'text' } });
	const say = (content) => api('/messages', { token: owner, body: { channel_id: general.id, content } });
	const inRoom = async () => (await api(`/messages/${general.id}?limit=100`, { token: owner })).messages.sort((a, b) => a.created_at - b.created_at);
	const from = async (name) => (await inRoom()).filter(({ username }) => username === name).map(({ content }) => content);
	// More than fits on a page of thirty. The last ones are in the picture of the change note.
	const before = [...Array.from({ length: 28 }, (_, at) => `line ${at + 1}`), 'Who has a tent for Saturday?', 'Mine fits four', 'Then I bring the stove', 'The bus leaves at nine', 'Somebody bring cards, please', 'See you all there'];
	for (const text of before) await say(text);

	const files = JSON.parse(/const files = (\{.*\});/.exec(await (await fetch(`${server.origin}/join`)).text())?.[1] ?? 'null');
	assert.ok(files?.room?.length, 'the page names the files of the small room; the server needs a static build');
	const app = [...files.door, ...files.app, ...files.languages.en.app].filter((path) => ![...files.join, ...files.room].includes(path));
	const join = async (name) => {
		const page = await (await browser.newContext({ ...devices['Pixel 7'], locale: 'en-US' })).newPage(), broken = [];
		page.setDefaultTimeout(30_000);
		page.on('pageerror', (error) => broken.push(error.message));
		const asked = [];
		page.on('request', (request) => { if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/messages') asked.push(Date.now()); });
		const { token } = await api('/invites', { token: owner, body: { expiresInHours: 1 } });
		await page.goto(`http://${home}/join#invite=${token}`, { waitUntil: 'commit' });
		await page.evaluate(() => { window.sameStart = true; });
		await page.locator('#new-name').fill(name);
		await page.locator('#new-password').fill(PASSWORD);
		await page.getByRole('button', { name: 'Join', exact: true }).click();
		const small = page.locator('.first-room'), words = () => small.locator('.first-room__words').allInnerTexts();
		return { page, broken, asked, small, words, field: page.locator('.first-room__input'), big: page.locator('.composer__input'), bigWords: async (text) => page.locator('.message').filter({ hasText: text }).count() };
	};

	{
		trouble = (path) => app.includes(path) ? 'all' : undefined;
		const { page, broken, asked, small, words, field, big, bigWords } = await join('Mia');
		await field.waitFor();
		await until('the messages are there', async () => (await words()).length === 30);
		assert.deepEqual(await words(), before.slice(4));
		await small.getByText('The rest of Wabi is still loading. You can write already.').waitFor();
		// Who can read along and how long it is kept, before the first word is written.
		assert.match(await small.locator('.first-room__reads').innerText(), /^Server-readable[^]+Kept 24 hours$/);
		assert.equal(await big.count(), 0, 'nothing of the app is here');
		await field.fill('hello from Mia'); await field.press('Enter');
		await until('it is in the room', async () => (await from('Mia')).length === 1);
		await picture(page, 'first-room');

		// The server gets the next one, and its answer is lost: the line breaks off, twice, or says nothing any more.
		for (const [how, times, text] of [['deaf', 2, 'did this get through?'], ['silent', 1, 'and this?']]) {
			let lose = times;
			asked.length = arrivals.length = 0;
			trouble = (path, method) => app.includes(path) ? 'all' : path === '/api/messages' && method === 'POST' && lose-- > 0 ? how : undefined;
			await field.fill(text); await field.press('Enter');
			await until('the answer was lost', () => lose < times);
			await say(`yes, ${text}`);
			await until('what others write comes too', async () => (await words()).includes(`yes, ${text}`));
			await until('it is not on its way any more', async () => await small.locator('article.waiting').count() === 0);
			const since = (when) => when.map((at) => at - when[0]), told = `${how}: the page sent after ${since(asked)} ms, the line got it after ${since(arrivals)} ms`;
			console.log(told);
			assert.deepEqual((await from('Mia')).filter((one) => one === text), [text], told);
			assert.equal((await words()).filter((one) => one === text).length, 1, told);
		}

		// The app arrives while somebody types. It waits for a pause, and the words go along.
		await field.pressSequentially('half a ', { delay: 50 });
		letGo();
		for (let keys = 0; keys < 40; keys++) { await field.pressSequentially('x', { delay: 20 }); await page.waitForTimeout(200); assert.ok(await small.isVisible(), 'not in the middle of a word'); }
		await small.waitFor({ state: 'detached' });
		assert.equal(await big.inputValue(), `half a ${'x'.repeat(40)}`);
		assert.ok(await big.evaluate((input) => document.activeElement === input), 'the cursor is in the field of the app');
		assert.equal(await page.evaluate(() => window.sameStart), true, 'nothing was loaded anew');
		assert.equal(new URL(page.url()).pathname === '/join', false);
		for (const text of ['hello from Mia', 'yes, and this?']) assert.equal(await bigWords(text), 1, text);
		await picture(page, 'first-room-app');
		await big.press('Enter');
		await until('the app sends it', async () => (await from('Mia')).length === 4);
		await page.goBack().catch(() => undefined);
		assert.notEqual(new URL(page.url()).pathname, '/join', 'the way back does not lead to the invitation');
		assert.deepEqual(broken, []);
		await page.context().close();
	}

	{ // The line breaks while the app takes over: requests and the live connection. Then it comes back.
		trouble = (path) => app.includes(path) ? 'all' : undefined;
		const { page, field, big, small, bigWords } = await join('Noah');
		await field.waitFor();
		letGo();
		await field.fill('one'); await field.press('Enter');
		let even = 0;
		trouble = (path, method) => /^\/(api|socket\.io)/.test(path) ? (method === 'POST' && ++even % 2 ? 'deaf' : 'cut') : undefined;
		for (const socket of sockets) socket.destroy();
		await field.fill('two').catch(() => {}); await field.press('Enter').catch(() => {});
		await page.waitForTimeout(6000);
		letGo();
		await big.waitFor();
		await small.waitFor({ state: 'detached', timeout: 90_000 });
		await until('both are in the room', async () => (await from('Noah')).length >= 2);
		await page.waitForTimeout(3000);
		assert.deepEqual(await from('Noah'), ['one', 'two']);
		for (const text of ['one', 'two']) assert.equal(await page.locator('.message').filter({ hasText: new RegExp(`\\b${text}\\b`) }).count(), 1, text);
		assert.ok(await bigWords('two'));
		await page.context().close();
	}

	// The page is closed while a message is on its way: one never got to the server, of the other only the answer is missing.
	for (const [who, how] of [['Uma', 'cut'], ['Kai', 'deaf']]) {
		trouble = (path, method) => app.includes(path) ? 'all' : path === '/api/messages' && method === 'POST' ? how : undefined;
		const { page, asked, field } = await join(who), text = `${who} was here`;
		await until('the messages are there', async () => await page.locator('.first-room__words').count() > 0);
		await field.fill(text); await field.press('Enter');
		await until('it has left', () => asked.length > 0);
		await page.waitForTimeout(500);
		const context = page.context(), next = await context.newPage();
		await page.close();
		assert.equal((await from(who)).length, how === 'deaf' ? 1 : 0);
		letGo();
		next.setDefaultTimeout(60_000);
		await next.goto(`http://${home}/`);
		await next.locator('.composer__input').waitFor();
		await until('the app has sent it', async () => (await from(who)).length > 0);
		await next.waitForTimeout(3000);
		assert.deepEqual(await from(who), [text]);
		assert.equal(await next.locator('.message').filter({ hasText: text }).count(), 1);
		await context.close();
	}

	{ // Words the server did not take stay here with the reason, also when the app is ready, until somebody touches them.
		trouble = (path, method) => app.includes(path) ? 'all' : path === '/api/messages' && method === 'POST' ? 'refuse' : undefined;
		const { page, field, big, small } = await join('Ida');
		await field.waitFor();
		await field.fill('no good'); await field.press('Enter');
		await small.getByText('Not sent: Made up for this check').waitFor();
		assert.equal(await field.inputValue(), 'no good');
		letGo();
		await big.waitFor({ state: 'attached' });
		await page.waitForTimeout(8000);
		assert.ok(await small.getByText('Not sent: Made up for this check').isVisible());
		await field.pressSequentially('!');
		await small.waitFor({ state: 'detached' });
		await until('the words are in the app', async () => await big.inputValue() === 'no good!');
		assert.deepEqual(await from('Ida'), []);
		await page.context().close();
	}

	{ // Scripts of the app are gone: a new start brings it, but not before the words in the field are sent.
		const scripts = files.door.filter((path) => path.endsWith('.js') && app.includes(path));
		assert.ok(scripts.length);
		let gone = true;
		trouble = (path) => scripts.includes(path) && gone ? 'cut' : undefined;
		const { page, field, big, small } = await join('Zoe');
		await field.waitFor();
		await field.fill('not sent yet');
		await small.getByText('Send or clear what you wrote, then the rest of Wabi opens.').waitFor({ timeout: 120_000 });
		await page.waitForTimeout(3000);
		assert.equal(await field.inputValue(), 'not sent yet');
		gone = false;
		await field.press('Enter');
		await big.waitFor({ timeout: 60_000 });
		assert.deepEqual(await from('Zoe'), ['not sent yet']);
		assert.equal(await page.evaluate(() => window.sameStart), undefined, 'this one was a new start');
		letGo();
		await page.context().close();
	}
	console.log('PASS: the small room after an invitation');
} catch (error) {
	if (process.env.WABI_SMOKE_SCREENSHOTS) await Promise.all(browser.contexts().flatMap((context) => context.pages()).map((page, at) => picture(page, `first-room-failed-${at}`).catch(() => undefined)));
	throw error;
} finally {
	await browser.close();
	line.close();
	line.closeAllConnections();
	await server.stop();
}
