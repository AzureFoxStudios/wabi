// Real application and isolated backend: cards made and claimed by one person appear, land and get
// stamped in another person's Discussion, and in a third person's Activity: on the stage, and docked
// beside another chat. Also what the board's own stack does with cards nobody has seen yet.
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
import { waitForState } from './office-state-wait.mjs';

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
const closeCard = async page => { await page.keyboard.press('Escape'); await page.locator('#project-card-form').waitFor({ state: 'detached' }); };
try {
	let ready = false;
	for (let attempt = 0; attempt < 150 && !ready; attempt++) {
		if (server.exitCode !== null) throw new Error(`Isolated backend exited: ${scratch}`);
		try { ready = (await fetch(`${backend}/readyz`)).ok; } catch { /* starting */ }
		if (!ready) await pause(100);
	}
	assert.ok(ready, 'isolated backend ready');
	async function call(who, method, path, body, extra = {}) {
		const response = await fetch(`${backend}${path}`, {
			method, headers: { 'Content-Type': 'application/json', ...(who ? { Authorization: `Bearer ${who.accessToken}`, ...(who.bot ? { Authorization: `Bot ${who.bot}` } : {}) } : {}), ...extra },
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
	// The owner's own AI, let into this project the way an owner does it.
	const stepup = async () => ({ 'X-Stepup-Token': (await call(mira, 'POST', '/api/auth/stepup', { password: 'Local-mobile-fixture-9825!' })).stepupToken });
	const helper = await call(mira, 'POST', '/api/bot/create', { username: 'Helper' }, await stepup());
	await call(mira, 'POST', '/api/bot/project-access', { botUserId: helper.botUserId ?? helper.userId ?? helper.id, channelId, allow: true }, await stepup());
	const bot = { bot: helper.botToken ?? helper.bot_token };
	assert.ok(bot.bot, 'the bot has a key');
	const make = (who, title, status = 'todo') => call(who, 'POST', `/api/projects/${channelId}/tasks`,
		{ operationId: randomUUID(), title, description: '', status, priority: 'medium' });
	await make(kai, 'Book the room');
	const oldCardMade = Date.now();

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
			// Card titles show in Activity without message previews.
			localStorage.setItem('notificationPreviewEnabled', 'false');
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
	// How often each card fell, however often its row was rebuilt.
	await talk.evaluate(() => {
		window.fell = {};
		document.addEventListener('animationstart', event => {
			if (!/card-land|stamp-press/.test(event.animationName)) return;
			const key = `${/stamp/.test(event.animationName) ? 'stamp ' : ''}${event.target.closest('li').querySelector('.title').textContent}`;
			window.fell[key] = (window.fell[key] ?? 0) + 1;
		}, true);
	});
	const card = title => talk.locator('.stream-cards .card').filter({ hasText: title });
	await card('Book the room').waitFor();
	assert.equal(await talk.locator('.stream-cards [data-play]').count(), 0, 'a card that was already there does not land');
	const say = async text => { const field = talk.locator('.composer__field textarea'); await field.fill(text); await field.press('Enter'); await talk.locator('.message').filter({ hasText: text }).first().waitFor(); };
	await say('Kai, can you split the opening into cards?');
	await say('Ana can take whatever is on paper.');

	const news = await open('activity', ana);
	await news.evaluate(() => window.dispatchEvent(new CustomEvent('wabi:navigate', { detail: { view: 'notifications' } })));
	await news.locator('main.activity').waitFor();
	// The server tells only those who are connected about a new card, and the page stands before it is.
	await waitForState(news, async () => {
		const { connected } = await import('/src/lib/socketConnectionState.ts');
		let now = false;
		connected.subscribe((value) => { now = value; })();
		return now;
	});
	const row = title => news.locator('.activity-row').filter({ hasText: title });
	assert.equal(await row('Book the room').count(), 0, 'Activity does not list a card from before it was open');

	// One card after another, the way somebody works through a list.
	// Activity counts what was made shortly before the first news too (FIRST_LOOK_MS): be past that.
	await pause(Math.max(0, oldCardMade + 16_000 - Date.now()));
	const cut = (Date.now() - filming) / 1000;
	const made = [];
	for (const title of ['Hang the street portraits', 'Print the captions', 'Invite local artists']) {
		made.push(await make(kai, title));
		await card(title).waitFor();
		await row(title).waitFor();
		await pause(700);
	}
	assert.equal(await row('Hang the street portraits').locator('.activity-row__where').textContent(), '#exhibition');
	assert.match(await row('Hang the street portraits').locator('.activity-row__sentence').textContent(), /Kai added 3 cards to #exhibition/);
	assert.equal(await news.locator('.activity-row').count(), 1, 'one entry for a project, however many cards');
	const newsCard = title => news.locator('.activity .card').filter({ hasText: title });
	assert.equal(await newsCard('Invite local artists').evaluate(node => node.parentElement.classList.contains('front')), true, 'the newest is open in Activity');
	assert.equal(await newsCard('Invite local artists').locator('.title').isVisible(), true, 'with its title, message previews being off');
	const order = await talk.locator('.messages-pane').evaluate(node => [...node.querySelectorAll('.message, .stream-cards .card')].map(item => item.textContent));
	const place = text => order.findIndex(item => item.includes(text));
	assert.ok(place('Book the room') < place('Kai, can you split'), 'an older card stands above the message');
	assert.ok(place('Ana can take') < place('Hang the street portraits'), 'a new card stands below it');
	assert.equal(await card('Print the captions').locator('.stamp').count(), 0);
	// One row, the newer card over the older one, the newest open in front.
	const geometry = titles => talk.evaluate(titles => titles.map(title => {
		const node = [...document.querySelectorAll('.stream-cards .card')].find(item => item.querySelector('.title').textContent === title);
		const { left, right, bottom, width } = node.getBoundingClientRect();
		return { left, right, bottom, width, front: node.parentElement.classList.contains('front') };
	}), titles);
	await pause(300);
	const [one, two, three] = await geometry(['Hang the street portraits', 'Print the captions', 'Invite local artists']);
	assert.ok(one.bottom === two.bottom && two.bottom === three.bottom, 'the cards lie in one row');
	assert.ok(two.left < one.right && three.left < two.right, 'each lies over the older one');
	assert.ok(three.front && !one.front && !two.front && three.width > two.width, 'the newest is open');
	const bottom = () => talk.locator('.messages').first().evaluate(node => node.scrollHeight - node.scrollTop - node.clientHeight);
	assert.ok(await bottom() < 4, 'the Discussion follows new cards');

	await call(ana, 'POST', `/api/projects/${channelId}/tasks/${made[1].taskId}/claim`, { expectedRevision: made[1].revision });
	await card('Print the captions').locator('.stamp').filter({ hasText: 'Ana has claimed this card' }).waitFor();
	await newsCard('Print the captions').locator('.stamp').filter({ hasText: 'Ana has claimed this card' }).waitFor();
	assert.equal(await newsCard('Print the captions').evaluate(node => node.parentElement.classList.contains('front')), true, 'a claimed card comes forward in Activity');
	await pause(900);
	assert.equal((await geometry(['Print the captions']))[0].front, true, 'a claimed card comes forward');
	await say('Lovely, Ana has the captions.');
	await pause(700);
	const cutEnd = (Date.now() - filming) / 1000;
	assert.equal(await talk.locator('.stream-cards [data-play]').count(), 0, 'landings end');
	await talk.screenshot({ path: `${out}/discussion.png` });
	await news.screenshot({ path: `${out}/activity.png` });

	// Talking while a list is being worked through: a message moves the card above it to another place
	// in the page, and the seventh card folds the first. Nothing may fall twice.
	const busy = ['Talk 1', 'Talk 2', 'Talk 3', 'Talk 4'];
	const chatter = (async () => { for (const text of busy) { await say(text); await pause(1300); } })();
	const names = Array.from({ length: 9 }, (_, n) => `Step ${n + 1}`);
	for (const title of names) { await make(bot, title); await card(title).waitFor({ state: 'attached' }); await pause(450); }
	await chatter;
	const list = Array.from({ length: 9 }, (_, n) => `Row ${n + 1}`);
	for (const title of list) { await make(bot, title); await card(title).waitFor({ state: 'attached' }); await pause(450); }
	// On a slow machine the last one has not begun to fall yet.
	await talk.waitForFunction(() => window.fell['Row 9']);
	const fell = await talk.evaluate(() => window.fell);
	console.log('fell', JSON.stringify(fell));
	for (const title of ['Hang the street portraits', 'Print the captions', 'stamp Print the captions', ...names, ...list]) assert.equal(fell[title], 1, `${title} falls once`);
	assert.equal(await card('Row 9').count(), 1);
	await talk.locator('.stream-cards .head').filter({ hasText: 'Helper · bot' }).first().waitFor();
	await row('Row 9').filter({ hasText: 'Helper' }).waitFor();
	// An older card comes out under the mouse, and goes back when the mouse leaves.
	await card('Row 3').hover({ position: { x: 12, y: 30 } });
	assert.ok((await geometry(['Row 3']))[0].width > 200, 'it opens at once, without closing under the mouse');
	await pause(300);
	assert.equal((await geometry(['Row 3']))[0].front, true, 'hovering brings a card out');
	await talk.screenshot({ path: `${out}/browsing.png` });
	await talk.mouse.move(640, 760);
	await pause(300);
	assert.equal((await geometry(['Row 9']))[0].front, true, 'the newest is open again');
	await card('Row 9').focus();
	await talk.keyboard.press('ArrowLeft');
	assert.equal((await geometry(['Row 8']))[0].front, true, 'the arrow keys browse');
	await talk.locator('.composer__field textarea').focus();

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
	await pause(1100);
	assert.equal(await talk.locator('.stream-cards').last().locator('li').evaluateAll(list => new Set(list.map(node => node.getBoundingClientRect().bottom)).size), 1, 'a burst is still one row');
	await talk.screenshot({ path: `${out}/burst.png` });
	assert.equal(await news.locator('.activity-row__cards li').evaluateAll(list => new Set(list.map(node => node.getBoundingClientRect().bottom)).size), 1, 'a burst is one row in Activity too');
	assert.equal(await news.locator('.activity-row').evaluateAll(list => list.some(node => node.getBoundingClientRect().right > innerWidth)), false, 'the row keeps to the page');
	await news.screenshot({ path: `${out}/activity-burst.png` });

	// Phone, dark and light, the light one with reduced motion.
	for (const [shade, theme] of [['dark', undefined], ['light', 'light']]) {
		const phone = await open(`phone-${shade}`, mira, { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, reducedMotion: theme ? 'reduce' : 'no-preference' });
		const tab = phone.locator('.project-tabs').getByRole('button', { name: 'Discussion' });
		// The app may still be choosing its first page, which would win over a single request.
		let there = false;
		for (let attempt = 0; attempt < 6 && !there; attempt++) {
			await phone.evaluate(id => window.dispatchEvent(new CustomEvent('wabi:navigate', { detail: { view: 'chat', channelId: id, stage: 'channel' } })), channelId);
			there = await tab.waitFor({ timeout: 4000 }).then(() => true, () => false);
		}
		assert.ok(there, `phone-${shade}: the project opens`);
		{
			await tab.click();
			await phone.locator('.stream-cards .stamp').first().waitFor({ state: 'attached' });
			await phone.locator('.stream-cards .stamp').first().scrollIntoViewIfNeeded();
			assert.equal(await phone.locator('.stream-cards').evaluateAll(list => list.some(node => node.getBoundingClientRect().right > innerWidth + 1)), false, 'cards fit a phone');
			if (theme) {
				await make(kai, 'Quiet arrival');
				const quiet = phone.locator('.stream-cards li[data-play]').filter({ hasText: 'Quiet arrival' });
				await quiet.waitFor({ state: 'attached' });
				assert.equal(await quiet.evaluate(node => getComputedStyle(node).animationName), 'none', 'reduced motion: nothing falls');
				await phone.locator('.stream-cards .stamp').first().scrollIntoViewIfNeeded();
			}
		}
		if (theme) {
			// The account's saved theme wins over anything seeded, so choose it the way Settings does.
			await phone.evaluate(async ([path, id]) => (await import(path)).themeStore.setThemeId(id), ['/src/lib/theme/themeStore.ts', theme]);
			await phone.waitForFunction(id => document.documentElement.getAttribute('data-theme') === id, theme);
			await pause(600);
		}
		await phone.screenshot({ path: `${out}/phone-${shade}.png` });
		if (!theme) {
			// The first tap brings a covered card out, the second opens that one and not its neighbour.
			const under = phone.locator('.stream-cards .card').filter({ hasText: 'Frame 7' });
			await under.tap({ position: { x: 8, y: 30 } });
			assert.ok(await under.evaluate(node => node.closest('li').classList.contains('front')), 'a tap brings a card out');
			await under.tap();
			await phone.locator('#card-title').waitFor();
			assert.equal(await phone.locator('#card-title').inputValue(), 'Frame 7');
		}
		await phone.context().close();
	}

	// A long Thai title keeps to its card, and a docked Discussion beside another channel gets it too.
	const dock = await open('dock', mira);
	await dock.locator('.sidebar, nav, aside').getByText('general', { exact: true }).first().click();
	await dock.evaluate(async id => { (await import('/src/lib/channelDockPanels.ts')).openChannelInDock({ id, name: 'exhibition' }); }, channelId);
	const docked = dock.locator('.stream-cards .card');
	await docked.first().waitFor();
	const thai = 'ตรวจสอบรายการอุปกรณ์สำหรับงานนิทรรศการภาพถ่ายและจัดเตรียมเอกสารให้ทีมอาสาสมัครก่อนวันเปิดงาน';
	await make(bot, thai);
	await docked.filter({ hasText: thai }).waitFor();
	assert.equal(await docked.filter({ hasText: thai }).evaluate(node => node.scrollWidth <= node.clientWidth + 1), true, 'a long title keeps to its card');
	await pause(1200);
	await dock.screenshot({ path: `${out}/docked.png` });

	// Pressing a card opens it on the board, from the Discussion and from Activity.
	await card('Print the captions').focus();
	await talk.keyboard.press('Enter');
	await talk.locator('#project-card-form').waitFor();
	assert.equal(await talk.locator('#card-title').inputValue(), 'Print the captions');
	await closeCard(talk);
	await newsCard('Frame 12').focus();
	await news.keyboard.press('Enter');
	await news.locator('#project-card-form').waitFor();
	assert.equal(await news.locator('#card-title').inputValue(), 'Frame 12');

	// Activity steps aside: docked beside another chat, it keeps receiving while its reader talks there.
	// The bursts above used up what an AI may write in one minute; the next part needs a fresh one.
	await pause(61_000);
	const beside = await open('beside', ana, { recordVideo: { dir: out, size: { width: 1280, height: 800 } } });
	const besideFrom = Date.now();
	// People steps aside, so that Activity has the dock to itself.
	await beside.locator('.right-panel').getByRole('button', { name: 'Unpin People' }).click();
	await beside.locator('.sidebar, nav, aside').getByText('general', { exact: true }).first().click();
	await beside.evaluate(() => window.dispatchEvent(new CustomEvent('wabi:navigate', { detail: { view: 'notifications' } })));
	await beside.locator('main.activity').waitFor();
	await make(bot, 'Print the map');
	await beside.locator('main.activity .card').filter({ hasText: 'Print the map' }).waitFor();
	await beside.getByRole('button', { name: 'Open beside' }).click();
	const panel = beside.locator('.right-panel section.activity');
	await panel.waitFor();
	assert.equal(await beside.locator('main.activity').count(), 0, 'the stage is the chat again');
	const field = beside.locator('.composer__field textarea');
	const panelCard = title => panel.locator('.card').filter({ hasText: title });
	assert.equal(await panelCard('Print the map').count(), 1, 'what Activity had collected moves along');
	await field.fill('I can bring the ladder on Friday.');
	for (const title of ['Borrow a ladder', 'Test the projector', 'Order the drinks']) { await make(bot, title); await panelCard(title).waitFor(); await pause(700); }
	await field.press('Enter');
	await beside.locator('.message').filter({ hasText: 'I can bring the ladder' }).first().waitFor();
	const ladder = await call(kai, 'GET', `/api/projects/${channelId}/tasks`).then(body => body.tasks.find(task => task.title === 'Borrow a ladder'));
	await call(kai, 'POST', `/api/projects/${channelId}/tasks/${ladder.taskId}/claim`, { expectedRevision: ladder.revision });
	await panelCard('Borrow a ladder').locator('.stamp').filter({ hasText: 'Kai has claimed this card' }).waitFor();
	await pause(1200);
	assert.equal(await panel.locator('.activity__scroll, .activity__tools, .activity-row__sentence').evaluateAll(list => list.some(node => node.scrollWidth > node.clientWidth + 1)), false, 'Activity fits the panel');
	await beside.screenshot({ path: `${out}/activity-docked.png` });
	const besideTo = Date.now();
	// Both at once, then only the stage: the panel must not take the stage's own bar with it.
	await beside.evaluate(() => window.dispatchEvent(new CustomEvent('wabi:navigate', { detail: { view: 'notifications' } })));
	await beside.locator('main.activity').waitFor();
	await beside.locator('.right-panel').getByRole('button', { name: 'Unpin Activity' }).click();
	await panel.waitFor({ state: 'detached' });
	await beside.locator('.stage-a__name').filter({ hasText: 'Activity' }).waitFor();
	await beside.getByRole('button', { name: 'Open beside' }).click();
	await panel.waitFor();
	await beside.locator('.right-panel').getByRole('button', { name: 'Open in center stage' }).click();
	await beside.locator('main.activity').waitFor();
	await panel.waitFor({ state: 'detached' });
	assert.equal(await beside.locator('main.activity .card').filter({ hasText: 'Borrow a ladder' }).count(), 1, 'and the cards came back with it');
	// A card pressed in the panel opens on the stage, and the panel stays.
	await beside.getByRole('button', { name: 'Open beside' }).click();
	await make(bot, 'Sweep the stage');
	await panelCard('Sweep the stage').waitFor();
	await pause(1200);
	await panelCard('Sweep the stage').click();
	await beside.locator('#project-card-form').waitFor();
	assert.equal(await beside.locator('#card-title').inputValue(), 'Sweep the stage');
	assert.equal(await panel.count(), 1, 'the panel stays');
	await closeCard(beside);
	// Lifted out over the page and put back, it keeps its cards and still receives.
	await beside.locator('.right-panel').getByRole('button', { name: 'Float over the page' }).first().click();
	const floating = beside.locator('.float[data-panel-id="activity"]');
	await floating.locator('.card').filter({ hasText: 'Sweep the stage' }).waitFor();
	await make(bot, 'Oil the hinges');
	await floating.locator('.card').filter({ hasText: 'Oil the hinges' }).waitFor();
	await pause(1200);
	await beside.screenshot({ path: `${out}/activity-floating.png` });
	await floating.getByRole('button', { name: 'Put back beside the page' }).click();
	await panelCard('Oil the hinges').waitFor();
	assert.equal(await panelCard('Sweep the stage').count(), 1, 'the cards are still there back in the dock');

	// The board's own stack. What came in while it was in use has not been seen, so dismissing keeps it.
	const tray = beside.locator('.tray');
	await beside.mouse.move(640, 300);
	await make(bot, 'Stack one');
	await tray.locator('.face').filter({ hasText: 'Stack one' }).waitFor();
	await pause(900);
	await tray.locator('.deck').hover();
	await make(bot, 'Stack two');
	await tray.locator('.pending').filter({ hasText: '+1' }).waitFor();
	await tray.getByRole('button', { name: /dismiss/i }).click();
	await tray.locator('.face').filter({ hasText: 'Stack two' }).waitFor();
	assert.equal(await tray.locator('.face').count(), 1, 'only the seen cards are put away');
	// A card opened from the stack and closed again gives the focus back; later cards still come up.
	await tray.locator('.deck').click();
	await beside.locator('#project-card-form').waitFor();
	await closeCard(beside);
	await beside.mouse.move(640, 300);
	await make(bot, 'Stack three');
	await tray.locator('.selected .face').filter({ hasText: 'Stack three' }).waitFor();
	assert.equal(await tray.locator('.pending').count(), 0, 'nothing waits behind the stack');
	await beside.screenshot({ path: `${out}/board-stack.png` });
	assert.deepEqual(errors, []);
	await beside.context().close();
	console.log(JSON.stringify({ besideVideo: await beside.video()?.path(), besideSeconds: (besideTo - besideFrom) / 1000 }));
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
