// A bot from nothing to an answer, the way the owner of a small server does it: make one on the page,
// save the program it gives you, start it for real, and roll dice in a channel. The server starts anew
// under it, it gets a new key, and the same in Python. Then an address that posts: what a script, a
// program made for Discord and GitHub send appears in the channel. Everything once more on a phone.
//
//   node scripts/ordinary-bots-browser-smoke.mjs
//
// It starts an empty server of its own (disposable-server.mjs) and needs Node 18 and Python 3.
// WABI_E2E_SHOTS names the folder the pictures go into.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { emptyServer } from './disposable-server.mjs';
import { openAdmin, openRoom, resizeWindow, waitForAppShell } from './smoke-shell.mjs';

const shots = await mkdtemp(`${process.env.WABI_E2E_SHOTS ?? tmpdir()}/wabi-bots-shots-`);
const folder = await mkdtemp(join(tmpdir(), 'wabi-bots-'));
const server = await emptyServer();
const base = server.origin;
const passed = [];
const ok = (what) => { passed.push(what); console.log(`ok  ${what}`); };
async function api(path, token, body, method = body ? 'POST' : 'GET') {
	const response = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
	const data = await response.json().catch(() => null);
	assert(response.ok, `${path}: ${response.status} ${JSON.stringify(data)}`);
	return data;
}
assert.equal((await api('/api/setup/status')).setupRequired, true, 'this server already has an owner; use an empty one');
const password = randomUUID();
const register = (name) => api('/api/auth/register', null, { username: name, handle: name, password });
const owner = await register('gardener'), member = await register('neighbour');
for (const { accessToken } of [owner, member]) await api('/api/server-center/reception/complete', accessToken, {});
for (const name of ['porch', 'kitchen', 'diary', 'office', 'balcony']) {
	const made = await api('/api/channels', owner.accessToken, { name, channel_type: 'text' });
	const id = made.channelId ?? made.channel_id ?? made.id ?? made.channel?.id;
	// For staff, and one that keeps nothing: no bot could work there.
	if (name === 'office') { await api(`/api/server-center/channel-gates/${id}`, owner.accessToken, { minRole: 'moderator' }, 'PUT'); continue; }
	await api(`/api/channels/${id}/join`, member.accessToken, {});
	if (name === 'balcony') await api(`/api/channels/${id}/retention`, owner.accessToken, { retention: 'live' }, 'PUT');
	if (name === 'diary') await api(`/api/server-center/ai-spaces/${id}`, owner.accessToken, { mode: 'human' }, 'PUT');
}

// A voice room inside one for staff is closed with it. A Project with a Live chat still has cards for a bot.
const inside = {};
for (const [name, channel_type, parentId] of [['bridge', 'voice'], ['booth', 'voice', 'bridge'], ['garden', 'planning']]) {
	const made = await api('/api/channels', owner.accessToken, { name, channel_type, ...(parentId ? { parentId: inside[parentId] } : {}) });
	inside[name] = made.channelId ?? made.channel_id ?? made.id ?? made.channel?.id;
}
await api(`/api/server-center/channel-gates/${inside.bridge}`, owner.accessToken, { minRole: 'moderator' }, 'PUT');
await api(`/api/channels/${inside.garden}/retention`, owner.accessToken, { retention: 'live' }, 'PUT');

const browser = await chromium.launch({ headless: process.env.WABI_E2E_HEADFUL !== '1', executablePath: process.env.WABI_BROWSER_EXECUTABLE || undefined });
const errors = [];
const wide = { width: 1280, height: 860 }, phone = { width: 390, height: 844 };
async function signIn(name) {
	const page = await (await browser.newContext({ viewport: wide, deviceScaleFactor: 2, permissions: ['clipboard-read', 'clipboard-write'] })).newPage();
	page.setDefaultTimeout(15_000);
	page.on('pageerror', (error) => errors.push(error.message));
	await page.goto(base);
	await page.locator('input[autocomplete="username"]').first().fill(name);
	await page.locator('input[type="password"]').first().fill(password);
	await page.keyboard.press('Enter');
	await waitForAppShell(page);
	return page;
}
/** Starts a saved program. `said` waits until it has said something. */
const running = new Set();
function start(program, ...file) {
	let out = '', over = null;
	const child = spawn(program, file, { cwd: folder, env: { PATH: process.env.PATH, LANG: 'C.UTF-8' } });
	running.add(child);
	for (const from of [child.stdout, child.stderr]) from.on('data', (data) => { out += data; });
	child.on('exit', (code) => { over = code; running.delete(child); });
	return {
		stop: () => child.kill(),
		async said(what, { within = 20_000, ended = false } = {}) {
			const heard = () => typeof what === 'string' ? out.includes(what) : what.test(out);
			for (const end = Date.now() + within; ; await new Promise((done) => setTimeout(done, 50))) {
				if (heard() && (!ended || over !== null)) return over;
				if (Date.now() > end || (over !== null && !heard())) throw new Error(`${file} did not say ${what}${ended ? ' and stop' : ''}. It said:\n${out}`);
			}
		},
		forget: () => { out = ''; }
	};
}

const page = await signIn('gardener'), other = await signIn('neighbour');
/** What the neighbour's page asked for because of a link: another server, or a preview from its own. */
const loaded = [];
other.on('request', (request) => { if (/^https?:/.test(request.url()) && (!request.url().startsWith(base) || /\/api\/(url-preview|image-proxy)/.test(request.url()))) loaded.push(request.url()); });
const table = page.locator('.ai-table'), question = page.getByRole('alertdialog');
const row = (name) => table.locator('li', { has: page.locator('strong', { hasText: new RegExp(`^${name}$`) }) });
const shot = (name, of = page) => of.screenshot({ path: `${shots}/${name}.png` });
const noSideways = async (where) => assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `${where} runs off the side`);
const say = async (words) => { const field = other.locator('.composer__input'); await field.fill(words); await field.press('Enter'); };
const inChat = (words) => other.locator('.chat-surface').getByText(words);
/** A picture, drawn here. */
const drawing = (color, sign) => page.evaluate(([color, sign]) => {
	const canvas = Object.assign(document.createElement('canvas'), { width: 256, height: 256 }), paper = canvas.getContext('2d');
	paper.fillStyle = color; paper.fillRect(0, 0, 256, 256);
	paper.fillStyle = '#fff';
	for (const [x, y] of sign) { paper.beginPath(); paper.arc(x, y, 22, 0, 7); paper.fill(); }
	return canvas.toDataURL('image/png').split(',')[1];
}, [color, sign]).then((data) => ({ name: 'picture.png', mimeType: 'image/png', buffer: Buffer.from(data, 'base64') }));
async function saveProgram() {
	const [file] = await Promise.all([page.waitForEvent('download'), table.getByRole('button', { name: /^Save dice\./ }).click()]);
	await file.saveAs(join(folder, file.suggestedFilename()));
	return file.suggestedFilename();
}
/** The same page with a key that opens nothing, for a picture that other people see. */
async function shotWithMadeUpKey(name) {
	const real = await table.getByLabel('Its key, shown only now').inputValue();
	const swap = ([from, to]) => {
		for (const field of document.querySelectorAll('.ai-table input')) if (field.value === from) field.value = to;
		for (const text of document.querySelectorAll('.ai-table pre')) text.firstChild.data = text.firstChild.data.replace(from, to);
	};
	const madeUp = 'wbt_this-key-is-made-up-and-opens-nothing';
	await page.evaluate(swap, [real, madeUp]);
	await table.getByRole('heading', { name: /is ready$/ }).scrollIntoViewIfNeeded();
	await shot(name);
	await page.evaluate(swap, [madeUp, real]);
}
const post = (address, body, headers = { 'Content-Type': 'application/json' }) => fetch(address, { method: 'POST', headers, body: typeof body === 'string' || body instanceof FormData || body instanceof URLSearchParams ? body : JSON.stringify(body) });

try {
	// ---- The three choices -------------------------------------------------------------------------
	await openAdmin(page);
	const sections = page.locator('.admin-center-stage').getByRole('navigation', { name: 'Server Center sections', exact: true });
	await sections.getByRole('button', { name: 'AI and bots', exact: true }).click();
	await table.getByText('No AI and no bot yet.').waitFor();
	const add = table.getByRole('button', { name: 'Add', exact: true });
	await add.click();
	for (const choice of ['Connect an AI', 'Make a bot', 'An address that posts']) await table.getByRole('button', { name: choice }).waitFor();
	await shot('1-three-choices');

	// ---- A bot -------------------------------------------------------------------------------------
	await table.getByRole('button', { name: 'Make a bot' }).click();
	const form = table.locator('form');
	assert.equal(await form.getByLabel('Name').inputValue(), 'dice');
	// Only channels a bot can work in, and the line above them counts just those.
	const offered = () => form.locator('.rooms .room b').allInnerTexts();
	const line = form.locator('summary');
	await line.filter({ hasText: 'Every channel a bot can work in' }).click();
	const names = await offered();
	for (const [name, there] of [['#porch', true], ['#kitchen', true], ['#diary', false], ['#office', false], ['#balcony', false], ['#bridge', false], ['#booth', false], ['#garden', true]]) assert.equal(names.includes(name), there, `${name} in ${names}`);
	assert.match(await line.innerText(), new RegExp(`\\(${names.length}\\)`));
	await form.getByText('Not listed: human spaces').waitFor();
	await line.click();
	await form.getByRole('button', { name: 'Cancel' }).click();
	// When nobody can tell which channels are closed to bots, none is chosen for the owner.
	await page.route('**/api/server-center/channel-gates', (route) => route.abort());
	await add.click();
	await table.getByRole('button', { name: 'Make a bot' }).click();
	await form.getByText('Wabi could not read which channels are closed to bots').waitFor();
	assert.match(await line.innerText(), /^0 of \d+ channels/);
	await page.unroute('**/api/server-center/channel-gates');
	await form.getByRole('button', { name: 'Cancel' }).click();
	await add.click();
	await table.getByRole('button', { name: 'Connect an AI' }).click();
	await form.getByText(/^Every channel \(\d+\), but staff channels stay closed/).waitFor();
	await form.getByRole('button', { name: 'Cancel' }).click();
	await add.click();
	await table.getByRole('button', { name: 'Make a bot' }).click();
	ok('a bot is offered the channels it can work in, and the page says which are left out');
	await form.locator('input[type="file"]').setInputFiles(await drawing('#b4472f', [[70, 70], [128, 128], [186, 186], [70, 186], [186, 70]]));
	await form.getByRole('button', { name: 'Change the picture' }).waitFor();
	await form.getByLabel('Your Wabi password').fill('not it');
	await form.getByRole('button', { name: 'Make the bot' }).click();
	await form.getByRole('alert').filter({ hasText: 'was not accepted' }).waitFor();
	assert.deepEqual((await api('/api/bot/ais', owner.accessToken)).ais, [], 'a wrong password made a bot');
	await form.getByLabel('Your Wabi password').fill(password);
	await form.getByRole('button', { name: 'Make the bot' }).click();
	await table.getByRole('heading', { name: 'dice is ready' }).waitFor();
	// As many as the line in the form said, and none that the server had to refuse.
	await table.getByText(`${names.length} channels`, { exact: true }).waitFor();
	assert.equal(await table.getByText('Human spaces were left out.').count(), 0);
	await table.getByText('Waiting for your bot…').waitFor();
	await table.getByText('Whoever has its key can also read the channels it is in').waitFor();
	assert.equal(await table.locator('.settings .room b', { hasText: '#kitchen' }).count(), 1);
	assert.equal(await table.locator('.settings .room b', { hasText: /^#(office|balcony|bridge|booth)$/ }).count(), 0, 'a channel where no bot works');
	await shotWithMadeUpKey('2-key');
	const key = await table.getByLabel('Its key, shown only now').inputValue();
	assert.match(key, /^wbt_/);
	assert.equal(await saveProgram(), 'dice.mjs');
	// Without what Node 18 brought, as on an older one.
	assert.equal(await start('node', '--import', 'data:text/javascript,delete globalThis.fetch', 'dice.mjs').said('This bot needs Node 18 or newer. This is Node ', { ended: true }), 1);
	let dice = start('node', 'dice.mjs');
	await dice.said('dice is listening. Write @dice 2d6 in the channel.');
	await table.getByText("It's here.").waitFor({ timeout: 10_000 });
	ok('made on the page, saved and started: the page says by itself that the bot is here');

	// ---- In the channel ----------------------------------------------------------------------------
	await openRoom(other, 'porch');
	const field = other.locator('.composer__input'), roll = other.locator('.command-palette [role=option]', { hasText: '/roll' });
	await field.pressSequentially('/r');
	await roll.filter({ hasText: 'dice' }).waitFor();
	await roll.locator('img').evaluate((image) => image.decode());
	await shot('3-slash', other);
	await roll.click();
	assert.equal(await field.inputValue(), '/roll ');
	await field.pressSequentially('2d6');
	await field.press('Enter');
	await inChat(/\d \+ \d = \d+/).waitFor();
	await say('@dice 3d8');
	await inChat(/\d \+ \d \+ \d = \d+/).waitFor();
	await other.mouse.move(0, 0);
	await shot('4-dice', other);
	assert.equal(await inChat('server AI').count(), 0, 'a dice program is no AI');
	ok('/roll 2d6 and @dice 3d8 get their answers, and the list shows the command with the bot’s picture');

	// ---- And /poll stays Wabi's ----------------------------------------------------------------------
	await field.fill('/');
	await roll.waitFor();
	const pollRow = other.locator('.command-palette [role=option]', { hasText: '/poll' });
	assert.equal(await pollRow.count(), 1, 'the list has both, a command of Wabi and one of a bot');
	await field.fill('');
	await field.pressSequentially('/pol');
	await pollRow.click();
	const asked = other.locator('#poll-question');
	await asked.waitFor();
	assert.deepEqual([await asked.inputValue(), await field.inputValue()], ['', ''], 'picked in the list, /poll opens its form');
	await other.getByRole('button', { name: 'Cancel' }).click();
	// A file that waits beside it is for the next message. A command of a bot goes along with one.
	await other.locator('.composer input[type="file"]:not([data-media-input])').first().setInputFiles({ name: 'rules.txt', mimeType: 'text/plain', buffer: Buffer.from('Highest roll begins') });
	const waiting = other.locator('.staged-file__name').filter({ hasText: 'rules.txt' });
	await waiting.waitFor();
	await field.fill('/poll Who begins, @dice?');
	await field.press('Enter');
	await asked.waitFor();
	assert.equal(await asked.inputValue(), 'Who begins, @dice?');
	assert.equal(await waiting.count(), 1, 'the file still waits');
	const choices = other.locator('.poll-form input.w-field');
	await choices.nth(1).fill('Gardener');
	await choices.nth(2).fill('Neighbour');
	await other.getByRole('button', { name: 'Send poll' }).click();
	const poll = other.locator('.poll').filter({ hasText: 'Who begins, @dice?' });
	await poll.locator('.poll__choice').filter({ hasText: 'Neighbour' }).click();
	await poll.locator('.poll__choice.picked').filter({ hasText: 'Neighbour' }).waitFor();
	assert.equal(await inChat('/poll').count(), 0, 'and /poll never went out as words');
	await field.fill('/roll 1d1');
	await field.press('Enter');
	await other.locator('.message').filter({ hasText: '/roll 1d1' }).filter({ hasText: 'rules.txt' }).waitFor();
	await waiting.waitFor({ state: 'detached' });
	ok('/poll is in the list beside /roll and opens its form, also with a file waiting; /roll goes out with the file');

	await field.fill('/');
	await roll.waitFor();
	await openRoom(other, 'diary');
	await other.locator('.composer__input').pressSequentially('/r');
	await other.locator('.command-palette').waitFor();
	await other.waitForTimeout(800);
	assert.equal(await roll.count(), 0, 'a human space offers the commands of a bot');
	await openRoom(other, 'porch');

	// ---- The server starts anew ----------------------------------------------------------------------
	dice.forget();
	await server.restart();
	await dice.said(/Trying again: [^]*Back again\./, { within: 60_000 });
	await waitForAppShell(other);
	const before = await inChat(/\d \+ \d \+ \d \+ \d = \d+/).count();
	await say('/roll 4d4');
	await other.waitForFunction((many) => [...document.querySelectorAll('.chat-surface *')].filter((one) => !one.children.length && /\d \+ \d \+ \d \+ \d = \d+/.test(one.textContent)).length > many, before, { timeout: 30_000 });
	ok('after a restart of the server the program comes back by itself and answers again');

	// ---- A new key, and Python ------------------------------------------------------------------------
	await table.getByRole('button', { name: 'New key…' }).click();
	await question.locator('input[type="password"]').fill(password);
	await page.keyboard.press('Enter');
	await table.getByText('dice has a new key. The old one is dead.').waitFor();
	assert.notEqual(await table.getByLabel('Its key, shown only now').inputValue(), key);
	assert.equal(await dice.said("The key isn't right (401). Make a new one in Server Center › AI and bots.", { ended: true }), 1);
	await table.getByText('Waiting for your bot…').waitFor();
	await table.getByRole('button', { name: 'Python', exact: true }).click();
	assert.equal(await saveProgram(), 'dice.py');
	assert.equal(await start('python3', '-c', "import sys; sys.version_info = (3, 5); exec(open('dice.py').read())").said('This bot needs Python 3.6 or newer. This is Python ', { ended: true }), 1);
	dice = start('python3', 'dice.py');
	await dice.said('dice is listening. Write @dice 2d6 in the channel.');
	await table.getByText("It's here.").waitFor({ timeout: 10_000 });
	await say('/roll 5d4');
	await inChat(/\d \+ \d \+ \d \+ \d \+ \d = \d+/).waitFor();
	const second = start('python3', 'dice.py');
	await second.said('dice is listening');
	assert.equal(await dice.said('Another program is listening with this key.', { ended: true }), 1);
	dice = second;
	ok('a new key ends the old program with a clear word, the Python one answers too, and only one listens');

	// ---- An address that posts --------------------------------------------------------------------------
	await add.click();
	await table.getByRole('button', { name: 'An address that posts' }).click();
	assert.equal(await form.getByLabel('Name').inputValue(), 'news');
	await form.getByLabel('Name').fill('builds');
	await form.locator('input[type="file"]').setInputFiles(await drawing('#2c5d63', [[70, 186], [128, 128], [186, 70]]));
	await form.getByRole('button', { name: /^Channel/ }).click();
	assert.equal(await page.getByRole('menuitemradio', { name: /^#(office|balcony|diary|garden)/ }).count(), 0, 'a channel where no address can post');
	await page.getByRole('menuitemradio', { name: '#porch' }).click();
	await form.getByLabel('Your Wabi password').fill(password);
	await form.getByRole('button', { name: 'Make the address' }).click();
	await table.getByRole('heading', { name: 'The address, shown only now' }).waitFor();
	const shown = async () => (await table.locator('.settings pre').allInnerTexts()).map((text) => text.trim());
	const [address, github] = await shown();
	assert(address.startsWith(`${base}/api/hooks/`) && github === `${address}/github`, address);
	await row('builds').getByText('#porch').first().waitFor();
	await table.getByRole('button', { name: 'Try it' }).click();
	await table.getByText('Sent. Look into #porch.').waitFor();
	await inChat('This address works.').waitFor();
	assert.equal((await post(address, { text: 'The cake is ready, @gardener' })).status, 200);
	await inChat('The cake is ready').waitFor();
	const files = new FormData();
	files.set('payload_json', JSON.stringify({ content: 'Nightly build is done', embeds: [{ title: 'All green', url: 'https://example.org/run/7' }] }));
	files.set('files[0]', new Blob(['log']), 'log.txt');
	assert.equal((await post(address, files, {})).status, 204);
	await inChat('Nightly build is done').waitFor();
	const push = { ref: 'refs/heads/main', compare: 'https://github.com/garden-club/seeds/compare/1a2b...3c4d', commits: [{ id: '3c4d' }, { id: '1a2b' }], head_commit: { message: 'Water the beans at noon\n\nThey were dry.' }, pusher: { name: 'neighbour' }, sender: { login: 'neighbour' }, repository: { full_name: 'garden-club/seeds' } };
	assert.equal((await post(github, new URLSearchParams({ payload: JSON.stringify(push) }), { 'X-GitHub-Event': 'push' })).status, 200);
	await inChat('neighbour pushed 2 commits to main in garden-club/seeds: Water the beans at noon').waitFor();
	const pull = { action: 'opened', pull_request: { number: 12, title: 'A frost warning for the porch', html_url: 'https://github.com/garden-club/seeds/pull/12' }, sender: { login: 'gardener' }, repository: { full_name: 'garden-club/seeds' } };
	assert.equal((await post(github, pull, { 'Content-Type': 'application/json', 'X-GitHub-Event': 'pull_request' })).status, 200);
	await inChat('gardener opened pull request #12 A frost warning for the porch in garden-club/seeds').waitFor();
	await other.waitForTimeout(600);
	await shot('5-github', other);
	assert.equal((await post(address, { text: 'https://pictures.example/cat.png and https://example.org/cats' })).status, 200);
	await inChat('https://pictures.example/cat.png').first().waitFor();
	await other.waitForTimeout(1000);
	assert.deepEqual(loaded, [], 'a link in a post of an address loaded something');
	// The same from the history, and the same words from a person do load: this check can see it.
	await other.reload();
	await waitForAppShell(other);
	await openRoom(other, 'porch');
	await inChat('https://pictures.example/cat.png').first().waitFor();
	await other.waitForTimeout(1000);
	assert.deepEqual(loaded, [], 'and not from the history either');
	await openRoom(other, 'kitchen');
	await say('https://pictures.example/dog.png');
	for (const end = Date.now() + 10_000; !loaded.length && Date.now() < end;) await other.waitForTimeout(100);
	assert(loaded.some((url) => url.includes('dog.png')), 'a picture a person links to');
	await openRoom(other, 'porch');
	ok('a link in a post of an address loads nothing, live and from the history');
	ok('an address takes text, a form with a file from a Discord program, and GitHub in both of its forms');

	await table.getByRole('button', { name: 'New address…' }).click();
	await question.locator('input[type="password"]').fill(password);
	await page.keyboard.press('Enter');
	await table.getByText('builds has a new address. The old one is dead.').waitFor();
	const [renewed] = await shown();
	assert.notEqual(renewed, address);
	assert.deepEqual([(await post(address, { text: 'old' })).status, (await post(renewed, { text: 'The new address works' })).status], [404, 200]);
	await inChat('The new address works').waitFor();
	ok('a new address ends the old one');

	// ---- Phone ---------------------------------------------------------------------------------------------
	await resizeWindow(page, phone);
	await table.scrollIntoViewIfNeeded();
	await noSideways('an address on a phone');
	await row('builds').getByRole('button', { name: 'Settings of builds' }).click();
	await table.locator('.settings').waitFor({ state: 'detached' });
	await noSideways('the table on a phone');
	await shot('6-phone-table');
	await add.click();
	await noSideways('the three choices on a phone');
	await shot('7-phone-choices');
	await table.getByRole('button', { name: 'Make a bot' }).click();
	assert.equal(await form.getByLabel('Name').inputValue(), 'dice-2', 'the name is free');
	await noSideways('the form on a phone');
	await shot('8-phone-form');
	await form.getByRole('button', { name: 'Cancel' }).click();
	await row('dice').getByRole('button', { name: 'Settings of dice' }).click();
	await table.getByRole('button', { name: 'New key…' }).click();
	await question.locator('input[type="password"]').fill(password);
	await page.keyboard.press('Enter');
	await table.getByRole('heading', { name: 'dice is ready' }).waitFor();
	await noSideways('the key on a phone');
	await shotWithMadeUpKey('9-phone-key');
	const small = await table.locator('.settings button:visible').evaluateAll((all) => all.filter((one) => one.getBoundingClientRect().height < 43 && !one.closest('.rooms')).map((one) => one.textContent.trim()));
	assert.deepEqual(small, [], 'a button too small for a thumb');
	await openRoom(other, 'porch');
	await resizeWindow(other, phone);
	await other.locator('.composer__input').fill('');
	await other.waitForTimeout(600);
	await shot('10-phone-chat', other);
	await resizeWindow(page, wide);
	ok('everything fits a phone');

	// ---- The end ----------------------------------------------------------------------------------------------
	await row('builds').getByRole('button', { name: 'Disconnect builds' }).click();
	await question.getByText('Its address stops working.').waitFor();
	await question.getByRole('button', { name: 'Disconnect', exact: true }).click();
	await table.getByText('builds is disconnected.').waitFor();
	assert.equal((await post(renewed, { text: 'gone' })).status, 404);
	await row('dice').getByRole('button', { name: 'Disconnect dice' }).click();
	await question.getByRole('button', { name: 'Disconnect', exact: true }).click();
	await table.getByText('No AI and no bot yet.').waitFor();
	ok('− ends a bot and an address');

	assert.deepEqual(errors, []);
	console.log(JSON.stringify({ passed: passed.length, shots }));
} catch (error) {
	await Promise.all([shot('failed-owner'), shot('failed-member', other)]).catch(() => {});
	console.log(`pictures: ${shots}`);
	throw error;
} finally {
	for (const child of running) child.kill();
	await browser.close();
	await server.stop();
	await rm(folder, { recursive: true, force: true });
}
