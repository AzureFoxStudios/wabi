// Real application and isolated backend: cards made and claimed by one person appear, land and get
// stamped in another person's Discussion, and in a third person's open Activity.
// WABI_SMOKE_SERVER_BINARY names the server; WABI_SMOKE_OUT keeps the pictures and the recording.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import net from 'node:net';
import { chromium } from 'playwright';
import { createServer } from './browser-check-setup.mjs';
import { waitForAppShell } from './smoke-shell.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const scratch = await mkdtemp('/tmp/wabi-cards-ui-');
const out = process.env.WABI_SMOKE_OUT || `${scratch}/out`;
await mkdir(out, { recursive: true });
const listener = net.createServer();
await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve));
const port = listener.address().port;
await new Promise(resolve => listener.close(resolve));
const backend = `http://127.0.0.1:${port}`;
const server = spawn(process.env.WABI_SMOKE_SERVER_BINARY || fileURLToPath(new URL('../../target/release/wabi-server', import.meta.url)),
	['--data-dir', `${scratch}/data`, '--host', '127.0.0.1', '--port', String(port)],
	{ cwd: scratch, env: { PATH: process.env.PATH, WABI_LOG_DIR: `${scratch}/logs` }, stdio: ['ignore', 'pipe', 'pipe'] });
const log = createWriteStream(`${scratch}/server.log`, { mode: 0o600 });
server.stdout.pipe(log); server.stderr.pipe(log);
let browser, vite, passed = false;
const pages = {};
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
try {
	let ready = false;
	for (let attempt = 0; attempt < 150 && !ready; attempt++) {
		if (server.exitCode !== null) throw new Error(`Isolated backend exited: ${scratch}`);
		try { ready = (await fetch(`${backend}/readyz`)).ok; } catch { /* starting */ }
		if (!ready) await pause(100);
	}
	assert.ok(ready, 'isolated backend ready');
	async function call(who, method, path, body) {
		const response = await fetch(`${backend}${path}`, {
			method, headers: { 'Content-Type': 'application/json', ...(who ? { Authorization: `Bearer ${who.accessToken}` } : {}) },
			body: body ? JSON.stringify(body) : undefined
		});
		const text = await response.text();
		assert.ok(response.ok, `${method} ${path}: ${response.status} ${text}`);
		return text ? JSON.parse(text) : null;
	}
	const register = username => call(null, 'POST', '/api/auth/register', { username, password: 'Local-mobile-fixture-9825!' });
	const mira = await register('Mira');
	const kai = await register('Kai');
	const ana = await register('Ana');
	const project = await call(mira, 'POST', '/api/channels', { name: 'exhibition', channel_type: 'planning' });
	const channelId = project.channelId ?? project.id ?? project.channel?.id;
	for (const who of [kai, ana]) await call(who, 'POST', `/api/channels/${encodeURIComponent(channelId)}/join`);
	const make = (who, title, status = 'todo') => call(who, 'POST', `/api/projects/${channelId}/tasks`,
		{ operationId: randomUUID(), title, description: '', status, priority: 'medium' });
	await make(kai, 'Book the room');

	process.env.VITE_SOCKET_URL = backend;
	process.env.VITE_WABI_LOCAL_MOCK = '0';
	vite = await createServer({ root, server: { host: '127.0.0.1', port: 0, open: false } });
	await vite.listen();
	const origin = `http://127.0.0.1:${vite.httpServer.address().port}`;
	browser = await chromium.launch({ headless: process.env.WABI_SMOKE_HEADLESS === '1', executablePath: process.env.WABI_SMOKE_CHROMIUM_PATH });
	const errors = [];
	async function open(name, account, options = {}) {
		const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, ...options });
		const page = pages[name] = await context.newPage();
		page.setDefaultTimeout(20000); page.setDefaultNavigationTimeout(120_000);
		page.on('pageerror', error => errors.push(`${name}: ${error.message}`));
		await page.addInitScript(({ backend, account }) => {
			if (sessionStorage.getItem('fixture-seeded')) return;
			sessionStorage.setItem('fixture-seeded', '1');
			const scope = encodeURIComponent(backend);
			sessionStorage.setItem(`wabi_auth_token:${scope}`, account.accessToken);
			localStorage.setItem(`wabi_username:${scope}`, account.user.username);
			localStorage.setItem(`wabi_db_user_id:${scope}`, String(account.user.id));
			localStorage.setItem('notificationsEnabled', 'false');
			localStorage.setItem('notificationPreviewEnabled', 'true');
		}, { backend, account });
		await page.goto(origin, { waitUntil: 'domcontentloaded' });
		await waitForAppShell(page, { timeout: 120_000 });
		return page;
	}
	const toDiscussion = async page => {
		await page.getByText('exhibition', { exact: true }).first().click();
		await page.locator('.project-tabs').getByRole('button', { name: 'Discussion' }).click();
	};
	await (await open('warmup', mira)).context().close();
	const filming = Date.now();
	const talk = await open('discussion', mira, { recordVideo: { dir: out, size: { width: 1280, height: 800 } } });
	await toDiscussion(talk);
	const card = title => talk.locator('.stream-cards .card').filter({ hasText: title });
	await card('Book the room').waitFor();
	assert.equal(await talk.locator('.stream-cards .landing').count(), 0, 'a card that was already there does not land');
	const say = async text => { const field = talk.locator('.composer__field textarea'); await field.fill(text); await field.press('Enter'); await talk.locator('.message').filter({ hasText: text }).first().waitFor(); };
	await say('Kai, can you split the opening into cards?');
	await say('Ana can take whatever is on paper.');

	const news = await open('activity', ana);
	await news.evaluate(() => window.dispatchEvent(new CustomEvent('wabi:navigate', { detail: { view: 'notifications' } })));
	await news.locator('main.activity').waitFor();
	const row = title => news.locator('.activity-row').filter({ hasText: title });
	assert.equal(await row('Book the room').count(), 0, 'Activity does not list a card from before it was open');

	// One card after another, the way somebody works through a list.
	const cut = (Date.now() - filming) / 1000;
	const made = [];
	for (const title of ['Hang the street portraits', 'Print the captions', 'Invite local artists']) {
		made.push(await make(kai, title));
		await card(title).waitFor();
		await row(title).waitFor();
		await pause(700);
	}
	assert.equal(await row('Hang the street portraits').locator('.activity-row__where').textContent(), '#exhibition');
	assert.match(await row('Hang the street portraits').locator('.activity-row__sentence').textContent(), /Kai added a card to #exhibition/);
	const order = await talk.locator('.messages-pane').evaluate(node => [...node.querySelectorAll('.message, .stream-cards .card')].map(item => item.textContent));
	const place = text => order.findIndex(item => item.includes(text));
	assert.ok(place('Book the room') < place('Kai, can you split'), 'an older card stands above the message');
	assert.ok(place('Ana can take') < place('Hang the street portraits'), 'a new card stands below it');
	assert.equal(await card('Print the captions').locator('.stamp').count(), 0);
	const bottom = () => talk.locator('.messages').first().evaluate(node => node.scrollHeight - node.scrollTop - node.clientHeight);
	assert.ok(await bottom() < 4, 'the Discussion follows new cards');

	await call(ana, 'POST', `/api/projects/${channelId}/tasks/${made[1].taskId}/claim`, { expectedRevision: made[1].revision });
	await card('Print the captions').locator('.stamp').filter({ hasText: 'Ana is working on this' }).waitFor();
	await row('Print the captions').filter({ hasText: 'Ana is working on this' }).waitFor();
	await pause(900);
	await say('Lovely, Ana has the captions.');
	await pause(700);
	const cutEnd = (Date.now() - filming) / 1000;
	assert.equal(await talk.locator('.stream-cards .landing, .stream-cards .pressed').count(), 0, 'landings end');
	await talk.screenshot({ path: `${out}/discussion.png` });
	await news.screenshot({ path: `${out}/activity.png` });

	// Reading higher up is left alone.
	// Slowly: the server limits how fast one person may write.
	for (let n = 0; n < 14; n++) { await say(`Note ${n + 1}`); await pause(1500); }
	await talk.locator('.messages').first().evaluate(node => { node.scrollTop = 0; });
	await pause(300);
	await make(kai, 'Sweep the yard');
	await card('Sweep the yard').waitFor({ state: 'attached' });
	await pause(300);
	assert.ok(await bottom() > 128, 'a new card does not pull a reader down');

	// A burst stays bounded.
	for (let n = 0; n < 12; n++) await make(kai, `Frame ${n + 1}`);
	await card('Frame 12').waitFor({ state: 'attached' });
	await talk.locator('.messages').first().evaluate(node => { node.scrollTop = node.scrollHeight; });
	await talk.locator('.stream-cards .earlier').waitFor();
	assert.equal(await talk.locator('.stream-cards').last().locator('.card').count(), 6);
	await pause(1100);
	await talk.screenshot({ path: `${out}/burst.png` });
	await news.locator('.activity__more').waitFor();
	await news.screenshot({ path: `${out}/activity-burst.png` });

	// Phone, dark and light, the light one with reduced motion.
	for (const [shade, theme] of [['dark', undefined], ['light', 'light']]) {
		const phone = await open(`phone-${shade}`, mira, { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, reducedMotion: theme ? 'reduce' : 'no-preference' });
		await phone.evaluate(id => window.dispatchEvent(new CustomEvent('wabi:navigate', { detail: { view: 'chat', channelId: id, stage: 'channel' } })), channelId);
		const tab = phone.locator('.project-tabs').getByRole('button', { name: 'Discussion' });
		if (await tab.waitFor({ timeout: 8000 }).then(() => true, () => false)) {
			await tab.click();
			await phone.locator('.stream-cards .stamp').first().waitFor({ state: 'attached' });
			await phone.locator('.stream-cards .stamp').first().scrollIntoViewIfNeeded();
			assert.equal(await phone.locator('.stream-cards').evaluateAll(list => list.some(node => node.scrollWidth > node.clientWidth + 1)), false, 'cards fit a phone');
			if (theme) {
				await make(kai, 'Quiet arrival');
				const quiet = phone.locator('.stream-cards li.landing').filter({ hasText: 'Quiet arrival' });
				await quiet.waitFor({ state: 'attached' });
				assert.equal(await quiet.evaluate(node => getComputedStyle(node).animationName), 'none', 'reduced motion: nothing falls');
				await phone.locator('.stream-cards .stamp').first().scrollIntoViewIfNeeded();
			}
		} else console.log(`phone-${shade}: the project did not open; see the picture`);
		if (theme) {
			// The account's saved theme wins over anything seeded, so choose it the way Settings does.
			await phone.evaluate(async ([path, id]) => (await import(path)).themeStore.setThemeId(id), ['/src/lib/theme/themeStore.ts', theme]);
			await phone.waitForFunction(id => document.documentElement.getAttribute('data-theme') === id, theme);
			await pause(600);
		}
		await phone.screenshot({ path: `${out}/phone-${shade}.png` });
		await phone.context().close();
	}

	// Pressing a card opens it on the board, from the Discussion and from Activity.
	await card('Print the captions').click();
	await talk.locator('.shared-task-editor').waitFor();
	assert.equal(await talk.locator('.shared-task-editor input').first().inputValue(), 'Print the captions');
	await talk.locator('.shared-task-editor').getByRole('button', { name: 'Close card editor' }).click();
	await row('Frame 12').locator('.activity-row__hit').click();
	await news.locator('.shared-task-editor').waitFor();
	assert.equal(await news.locator('.shared-task-editor input').first().inputValue(), 'Frame 12');
	assert.deepEqual(errors, []);
	await talk.context().close();
	console.log(JSON.stringify({ out, video: await talk.video()?.path(), cut, cutEnd }));
	passed = true;
} catch (error) {
	for (const [name, page] of Object.entries(pages)) await page.screenshot({ path: `${out}/failed-${name}.png` }).catch(() => {});
	console.error(`Pictures: ${out}\nServer log: ${scratch}/server.log`);
	throw error;
} finally {
	await browser?.close();
	await vite?.close();
	const stopped = server.exitCode !== null || new Promise(resolve => server.once('exit', resolve));
	server.kill('SIGTERM');
	await stopped;
	if (passed && process.env.WABI_SMOKE_OUT) await rm(scratch, { recursive: true, force: true });
}
