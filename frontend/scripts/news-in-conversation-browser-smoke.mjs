// Forum posts, wiki pages and gallery pictures between the messages of a project's Discussion, in the
// real app against an empty server of its own, with made-up people: each appears where it happened,
// moves on when it is answered or edited, and opens what it shows; votes and comments count up; a
// spoiler stays covered; thirty people sending pictures at once make one row; somebody who reads
// further up is not moved; nothing moves for a person who asked for less motion.
// Run from frontend, after a static build: node scripts/news-in-conversation-browser-smoke.mjs
// WABI_NEWS_SHOTS=<folder> keeps pictures of the screen there. WABI_SMOKE_BROWSER=firefox takes Firefox.
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { chromium, firefox } from 'playwright';
import { emptyServer } from './disposable-server.mjs';
import { waitForAppShell } from './smoke-shell.mjs';

// Thirty people work from one address here.
const { origin, stop } = await emptyServer({ env: { WABI_RATE_LIMIT_RPS: '200', WABI_RATE_LIMIT_BURST: '400' } });
async function call(who, method, path, body, raw) {
	const response = await fetch(`${origin}/api${path}`, {
		method, headers: { 'Content-Type': raw ? 'application/octet-stream' : 'application/json', ...raw?.headers, ...(who ? { Authorization: `Bearer ${who.accessToken}` } : {}) },
		body: raw ? raw.bytes : body ? JSON.stringify(body) : undefined
	});
	const text = await response.text();
	assert.ok(response.ok, `${method} ${path}: ${response.status} ${text}`);
	return text ? JSON.parse(text) : null;
}
let people = 0;
/** One address may sign up only a few people an hour, so each comes from its own. */
const register = username => new Promise((done, fail) => {
	const asked = request(`${origin}/api/auth/register`, { method: 'POST', localAddress: `127.0.0.${++people + 1}`, headers: { 'Content-Type': 'application/json' } }, async response => {
		let text = '';
		for await (const part of response) text += part;
		if (response.statusCode < 300) done(JSON.parse(text)); else fail(new Error(`${username}: ${response.statusCode} ${text}`));
	});
	asked.on('error', fail);
	asked.end(JSON.stringify({ username, password: 'Disposable-News-2026!' }));
});
const pause = ms => new Promise(done => setTimeout(done, ms));

const chrome = process.env.WABI_SMOKE_BROWSER !== 'firefox';
const browser = await (chrome ? chromium : firefox).launch({ headless: process.env.WABI_SMOKE_HEADLESS === '1', executablePath: chrome ? process.env.WABI_SMOKE_CHROMIUM_PATH : undefined });
const errors = [];
let shots = 0;
const picture = async (page, name) => {
	if (process.env.WABI_NEWS_SHOTS) await page.screenshot({ path: `${process.env.WABI_NEWS_SHOTS}/news-${String(++shots).padStart(2, '0')}-${name}.png` });
};
const STYLES = ['write', 'drop', 'flip'];
async function signedIn(person, { style, ...options } = {}) {
	const page = await (await browser.newContext({ viewport: { width: 1280, height: 860 }, ...options })).newPage();
	page.setDefaultTimeout(20000);
	page.on('pageerror', error => errors.push(error.message));
	await page.addInitScript(({ origin, person, style }) => {
		// What moved, and when: each thing under its own name.
		window.moved = [];
		const animate = Element.prototype.animate;
		Element.prototype.animate = function (...args) {
			const thing = this.closest('.stream-news .thing'), name = thing?.dataset.news ?? thing?.dataset.picture;
			if (name) window.moved.push({ name, at: performance.now() });
			return animate.apply(this, args);
		};
		// And what was heard.
		window.heard = [];
		const start = OscillatorNode.prototype.start;
		OscillatorNode.prototype.start = function (at) { window.heard.push({ pitch: Math.round(this.frequency.value), type: this.type, at }); return start.call(this, at); };
		if (style && !localStorage.getItem('wabi.projectNews')) localStorage.setItem('wabi.projectNews', JSON.stringify({ style }));
		const scope = encodeURIComponent(origin);
		sessionStorage.setItem(`wabi_auth_token:${scope}`, person.accessToken);
		localStorage.setItem(`wabi_username:${scope}`, person.user.username);
		localStorage.setItem(`wabi_db_user_id:${scope}`, String(person.user.id));
		localStorage.setItem('notificationsEnabled', 'false');
	}, { origin, person, style });
	await page.goto(origin);
	await waitForAppShell(page);
	return page;
}
async function toDiscussion(page) {
	const channels = page.locator('.mobile-bottom-nav .mnav-tab[data-nav="channels"]');
	if (await channels.isVisible()) await channels.click();
	await page.getByText('exhibition', { exact: true }).first().click();
	await page.locator('.project-tabs').getByRole('button', { name: 'Discussion' }).click();
}
/** Pictures with something to see in them. */
const paint = (page, count) => page.evaluate(count => Array.from({ length: count }, (_, n) => {
	const canvas = Object.assign(document.createElement('canvas'), { width: n % 3 === 1 ? 420 : 640, height: 440 });
	const pen = canvas.getContext('2d'), sky = pen.createLinearGradient(0, 0, 0, 440), hue = (n * 67 + 210) % 360;
	sky.addColorStop(0, `hsl(${hue} 60% 30%)`); sky.addColorStop(1, `hsl(${hue + 60} 75% 72%)`);
	pen.fillStyle = sky; pen.fillRect(0, 0, 640, 440);
	pen.fillStyle = '#fff3c4'; pen.beginPath(); pen.arc(130 + n * 40, 120, 40, 0, 7); pen.fill();
	for (const layer of [0, 1, 2]) {
		pen.fillStyle = `hsl(${hue + 120} 35% ${34 - layer * 10}%)`; pen.beginPath(); pen.moveTo(0, 440);
		for (let x = 0; x <= 640; x += 8) pen.lineTo(x, 260 + layer * 50 + Math.sin(x / (70 - layer * 16) + n + layer) * 32);
		pen.lineTo(640, 440); pen.fill();
	}
	return canvas.toDataURL('image/png').split(',')[1];
}), count).then(list => list.map(data => Buffer.from(data, 'base64')));

try {
	const mira = await register('Mira'), kai = await register('Kai'), ana = await register('Ana');
	const project = await call(mira, 'POST', '/channels', { name: 'exhibition', channel_type: 'planning' });
	const room = project.channelId ?? project.id ?? project.channel?.id;
	for (const who of [kai, ana]) await call(who, 'POST', `/channels/${room}/join`);
	const post = (who, title, body) => call(who, 'POST', `/forum/${room}/threads`, { title, body }).then(made => made.thread_id);
	const reply = (who, thread, body) => call(who, 'POST', `/forum/${room}/threads/${thread}/posts`, { body }).then(made => made.post_id);
	const vote = (who, thread, direction) => call(who, 'POST', `/forum/${room}/threads/${thread}/posts/${thread}/vote`, { direction });
	const write = (who, title, body) => call(who, 'POST', `/wiki/${room}/pages`, { title, body });
	const edit = (who, page, body) => call(who, 'PUT', `/wiki/${room}/pages/${page.pageId}`, { title: page.title, body, expectedUpdatedAtMicros: page.updatedAtMicros });
	const send = (who, content) => call(who, 'POST', '/messages', { channel_id: room, content });
	const album = (await call(ana, 'POST', '/albums', { scopeType: 'channel', scopeId: room, name: 'Set-up' })).album.id;
	async function upload(who, name, bytes) {
		const started = await call(who, 'POST', '/upload/resumable/init', { fileName: name, fileSize: bytes.length, channelId: room, mimeType: 'image/png', forAlbum: true });
		await call(who, 'PUT', `/upload/resumable/chunk?uploadId=${encodeURIComponent(started.uploadId)}&offset=0`, null, { bytes, headers: { 'X-Upload-Token': started.uploadToken } });
		return call(who, 'POST', '/upload/resumable/complete', { uploadId: started.uploadId, uploadToken: started.uploadToken });
	}
	async function hang(who, name, bytes, more = {}) {
		const file = await upload(who, name, bytes);
		const { item } = (await call(who, 'POST', `/albums/${album}/items`, { attachmentUrl: file.fileUrl, attachmentName: name, attachmentSize: bytes.length, attachmentMime: 'image/png', ...more }));
		return `album-${album}-item-${item.id}`;
	}

	await post(kai, 'Who has a van on Friday?', 'Three crates, 10 km, before noon.');
	const filmed = process.env.WABI_NEWS_FILM;
	const talk = await signedIn(mira, { style: filmed, ...(filmed ? { recordVideo: { dir: process.env.WABI_NEWS_SHOTS, size: { width: 1280, height: 860 } } } : {}) });
	const paintings = await paint(talk, 6);
	await toDiscussion(talk);
	const news = page => page.locator('.stream-news');
	const thing = (page, text) => page.locator('.stream-news .thing').filter({ hasText: text });
	const say = async (page, text) => { const field = page.locator('.composer__field textarea'); await field.fill(text); await field.press('Enter'); await page.locator('.message').filter({ hasText: text }).first().waitFor(); };
	/**
	 * Everything that moved since the last time this was asked, by name. An arrival starts its parts one after
	 * another and takes about two seconds, more on a busy computer: it is over once nothing has begun for a while.
	 */
	const moves = async page => {
		await pause(1800);
		const until = Date.now() + 15000;
		while (Date.now() < until && await page.evaluate(() => window.moved.length > 0 && performance.now() - window.moved.at(-1).at < 1500)) await pause(100);
		return page.evaluate(() => { const names = [...new Set(window.moved.map(one => one.name))]; window.moved = []; return names; });
	};
	await thing(talk, 'Who has a van').waitFor();
	assert.deepEqual(await moves(talk), [], 'what was there before does not play');
	await say(talk, 'The hall is ours until Sunday night.');
	await say(talk, 'I start with the rails.');
	const mark = async name => { if (filmed) console.log('film', name, await talk.evaluate(() => performance.now() / 1000)); };

	await mark('post');
	const frame = await post(kai, 'Which frame for the big print?', 'Steel is **4 kg**. Will the wall take it? ||The wall is cardboard||');
	await thing(talk, 'Which frame').waitFor();
	assert.deepEqual(await moves(talk), [`post:${frame}`]);
	assert.doesNotMatch(await thing(talk, 'Which frame').textContent(), /cardboard/, 'a spoiler in a post stays one');
	await mark('page');
	const plan = await write(ana, 'Hanging plan', '# Hall A\n40 steel rails\n\nHall B: 22 wood frames');
	const page = plan.page ?? plan;
	await thing(talk, 'Hanging plan').waitFor();
	assert.deepEqual(await moves(talk), [`page:${page.pageId}`]);
	await mark('pictures');
	const hung = [];
	for (const [n, name] of ['wall.png', 'rails.png', 'crates.png'].entries()) hung.push(await hang(ana, name, paintings[n]));
	await talk.locator('[data-picture]').nth(2).waitFor();
	await pause(700);
	assert.deepEqual((await moves(talk)).filter(name => hung.includes(name)).length, 3);
	await picture(talk, 'arrived');
	if (filmed) {
		await mark('votes');
		await vote(ana, frame, 'up'); await vote(mira, frame, 'up');
		await moves(talk);
		await mark('reply');
		const answer = await reply(ana, frame, 'Yes, with two anchors.');
		await moves(talk);
		await mark('edit');
		await edit(kai, page, '# Hall A\n44 steel rails\n\nHall B: 22 wood frames');
		await moves(talk);
		await mark('comment');
		await call(kai, 'POST', `/gallery/${room}/works/${hung[1]}/feedback`, { comment: 'Move this one left.', xPercent: 30, yPercent: 40 });
		await moves(talk);
		await mark('solved');
await call(kai, 'POST', `/forum/${room}/threads/${frame}/posts/${answer}/solution`, {});
		await moves(talk);
		await picture(talk, `film-${filmed}`);
		await talk.context().close();
	} else {
		const topOf = (page, text) => page.locator('.message').filter({ hasText: text }).first().evaluate(node => Math.round(node.getBoundingClientRect().top));
		const open = (page, tab) => page.locator('.project-tabs').getByRole('button', { name: tab, exact: true }).click();

		// The other two ways, on two more screens: what happens to a thing moves that thing, once.
		const lands = await signedIn(kai, { style: 'drop' }), turns = await signedIn(ana, { style: 'flip' });
		const all = [talk, lands, turns];
		for (const page of [lands, turns]) { await toDiscussion(page); await thing(page, 'Hanging plan').waitFor(); }
		const step = async (what, name, act) => {
			await Promise.all(all.map(moves));
			const made = await act();
			for (const [n, moved] of (await Promise.all(all.map(moves))).entries()) assert.deepEqual(moved, [name], `${STYLES[n]}: ${what}`);
			return made;
		};
		for (const page of [lands, turns]) assert.deepEqual(await moves(page), [], 'opening a Discussion plays nothing');
		await step('votes', `post:${frame}`, async () => { await vote(ana, frame, 'up'); await vote(mira, frame, 'up'); });
		for (const page of all) assert.equal(await thing(page, 'Which frame').locator('.up .num').textContent(), '2');
		const answer = await step('a reply', `post:${frame}`, () => reply(ana, frame, 'Yes, with two anchors.'));
		for (const page of all) assert.equal(await news(page).last().locator('.title').textContent(), 'Which frame for the big print?', 'it moves to where it was answered');
		await step('an edit', `page:${page.pageId}`, () => edit(kai, page, '# Hall A\n44 steel rails\n\nHall B: 22 wood frames'));
		await step('a comment', hung[1], () => call(kai, 'POST', `/gallery/${room}/works/${hung[1]}/feedback`, { comment: 'Move this one left.', xPercent: 30, yPercent: 40 }));
		for (const page of all) assert.equal(await page.locator(`[data-picture="${hung[1]}"] .count .n`).textContent(), '1');
		await step('solved', `post:${frame}`, () => call(kai, 'POST', `/forum/${room}/threads/${frame}/posts/${answer}/solution`, {}));
		for (const [n, page] of all.entries()) { assert.match(await thing(page, 'Which frame').textContent(), /Solved/); await picture(page, STYLES[n]); }

		// Coming back plays nothing again.
		await open(talk, 'Board'); await open(talk, 'Discussion');
		await thing(talk, 'Which frame').waitFor();
		assert.deepEqual(await moves(talk), [], 'coming back plays nothing');
		await lands.reload(); await waitForAppShell(lands); await toDiscussion(lands);
		await thing(lands, 'Which frame').waitFor();
		assert.deepEqual(await moves(lands), [], 'a reload plays nothing');

		// A covered picture stays covered, and nothing says what it is.
		const secret = await hang(kai, 'the-ending.png', paintings[3]);
		await call(kai, 'PUT', `/albums/${album}/items/${secret.split('-item-')[1]}/spoiler`, { spoiler: true });
		const cover = turns.locator(`[data-picture="${secret}"]`);
		await cover.waitFor(); await pause(2500);
		assert.match(await cover.getAttribute('aria-label'), /^Spoiler/);
		assert.doesNotMatch(await turns.locator('.stream-news').evaluateAll(list => list.map(node => node.textContent + [...node.querySelectorAll('[aria-label]')].map(one => one.getAttribute('aria-label'))).join(' ')), /ending/);
		await picture(turns, 'covered');

		// Somebody who reads further up is not moved.
		for (let n = 1; n <= 26; n++) await send(n % 2 ? kai : ana, `Row ${n}, hung and level.`);
		await talk.locator('.message').filter({ hasText: 'Row 26,' }).waitFor();
		// Not while the list still goes down to that last row: the wheel would do nothing.
		for (let was = NaN, is = 0; was !== is; was = is, is = await topOf(talk, 'Row 26,')) await pause(300);
		await talk.mouse.move(580, 440);
		await talk.mouse.wheel(0, -500); await pause(900);
		const middle = await talk.locator('.message').evaluateAll(list => list.find(node => node.getBoundingClientRect().top > 160).textContent.match(/Row \d+,/)?.[0]);
		assert.ok(middle && middle !== 'Row 18,', `${middle} is on screen, further up`);
		const before = await topOf(talk, middle);
		const late = await post(ana, 'Who keeps the keys?', 'The hall closes at ten.');
		await thing(talk, 'Who keeps').waitFor({ state: 'attached' });
		for (let turn = 0; turn < 12; turn++) { assert.ok(Math.abs(await topOf(talk, middle) - before) <= 1, `${middle} moved while a post came in`); await pause(120); }
		await reply(kai, late, 'I do.');
		await edit(ana, (await call(ana, 'GET', `/wiki/${room}/pages/${page.pageId}`)).page ?? await call(ana, 'GET', `/wiki/${room}/pages/${page.pageId}`), '# Hall A\n46 steel rails');
		for (let turn = 0; turn < 20; turn++) { assert.ok(Math.abs(await topOf(talk, middle) - before) <= 1, `${middle} moved while a post was answered and a page edited`); await pause(120); }
		await picture(talk, 'further-up');
		await say(talk, 'Back at the end.');

		// Thirty people at once: one row, in seconds, and few questions to the server.
		const crowd = await Promise.all(Array.from({ length: 30 }, (_, n) => register(`Guest${n + 1}`)));
		for (const who of crowd) await call(who, 'POST', `/channels/${room}/join`);
		const files = [];
		for (const [n, who] of crowd.entries()) files.push(await upload(who, `view-${n + 1}.png`, paintings[n % 6]));
		let asked = 0;
		talk.on('request', request => { if (/\/news\?/.test(request.url())) asked++; });
		await Promise.all(all.map(moves));
		await Promise.all(all.map(page => page.evaluate(() => { window.heard = []; })));
		const began = Date.now();
		const crowded = await Promise.all(crowd.map(async (who, n) => {
			await pause(Math.random() * 4000);
			const { item } = await call(who, 'POST', `/albums/${album}/items`, { attachmentUrl: files[n].fileUrl, attachmentName: `view-${n + 1}.png`, attachmentSize: paintings[n % 6].length, attachmentMime: 'image/png' });
			return `album-${album}-item-${item.id}`;
		}));
		await pause(1200); await picture(talk, 'crowd-on-its-way');
		const row = talk.locator('.stream-news').last();
		await row.locator('.head').filter({ hasText: 'added 30 pictures' }).waitFor();
		console.log(`30 people: all there after ${Date.now() - began} ms, ${asked} reads by one browser`);
		assert.ok(asked <= 8, `${asked} reads for 30 pictures`);
		await pause(2500);
		assert.match(await row.locator('.head').textContent(), /28 others/);
		const moved = await moves(talk);
		assert.ok(moved.length >= 25 && moved.every(name => crowded.includes(name)), `${moved.length} pictures came in one by one`);
		await picture(talk, 'crowd');
		// Each is the next note, one kind of sound for each way to come in.
		const [written, dropped, flipped] = await Promise.all(all.map(page => page.evaluate(() => window.heard)));
		for (const list of [written, dropped, flipped]) assert.ok(list.length > 30, `${list.length} tones`);
		assert.ok(flipped.some(tone => tone.type === 'triangle') && written.every(tone => tone.type === 'sine'));
		assert.deepEqual(written.filter((_, n) => n % 2 === 0).slice(0, 5).map(tone => tone.pitch), [262, 294, 330, 349, 392], 'the scale goes up');

		// What it costs the server when all of them look at the same moment.
		const times = (await Promise.all([...crowd, ...crowd].map(async who => { const at = performance.now(); await call(who, 'GET', `/projects/${room}/news?kinds=forum,wiki,gallery`); return performance.now() - at; }))).sort((a, b) => a - b);
		console.log(`60 reads at once: half done in ${Math.round(times[30])} ms, all in ${Math.round(times[59])} ms`);

		// Sound off is silent.
		await turns.evaluate(() => { window.heard = []; localStorage.setItem('wabi.projectNews', JSON.stringify({ style: 'flip', sound: false })); });
		await turns.reload(); await waitForAppShell(turns); await toDiscussion(turns);
		await turns.locator('[data-picture]').last().waitFor();

		// Less motion: it is simply there. On a phone the row fits.
		const calm = await signedIn(crowd[0], { reducedMotion: 'reduce' });
		const phone = await signedIn(crowd[1], { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: chrome });
		for (const page of [calm, phone]) { await toDiscussion(page); await page.locator('[data-picture]').last().waitFor(); }
		for (const page of [calm, phone, turns]) await moves(page);
		await send(kai, 'More pictures?');
		await pause(11000);
		const extra = [];
		for (let n = 0; n < 5; n++) extra.push(await hang(ana, `late-${n}.png`, paintings[n]));
		for (const page of [calm, phone, turns]) await page.locator(`[data-picture="${extra[4]}"]`).waitFor();
		assert.deepEqual(await moves(calm), [], 'less motion: nothing moves');
		assert.deepEqual(await calm.evaluate(() => window.heard), [], 'less motion: no scale either');
		assert.equal((await moves(phone)).filter(name => extra.includes(name)).length, 5);
		assert.equal((await moves(turns)).filter(name => extra.includes(name)).length, 5);
		assert.deepEqual(await turns.evaluate(() => window.heard), [], 'sound off is silent');
		await picture(calm, 'calm'); await picture(phone, 'phone');
		assert.ok(await phone.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'nothing sticks out on a phone');

		// A press opens it. On a phone the first tap brings a picture out from under the others.
		const under = phone.locator(`[data-picture="${extra[1]}"]`);
		await under.tap({ position: { x: 12, y: 60 } });
		assert.ok(await under.evaluate(node => node.closest('.held').classList.contains('front')));
		assert.equal(await phone.locator('.viewer').count(), 0);
		await under.tap();
		await phone.locator('.viewer').filter({ hasText: 'late-1.png' }).waitFor(); await picture(phone, 'phone-opened');
		await thing(talk, 'Who keeps').click();
		await talk.getByRole('heading', { name: 'Who keeps the keys?' }).waitFor();
		await picture(talk, 'opened-post');
		await toDiscussion(talk);
		await thing(talk, 'Hanging plan').click();
		await talk.locator('.wiki-article').getByText('46 steel rails').waitFor();
		await toDiscussion(talk);
		await talk.locator(`[data-picture="${extra[4]}"]`).click();
		await talk.locator('.viewer').filter({ hasText: 'late-4.png' }).waitFor();
		await picture(talk, 'opened-picture');
	}
} catch (error) {
	for (const context of browser.contexts()) for (const page of context.pages()) await picture(page, 'failed').catch(() => {});
	throw error;
} finally {
	await browser.close();
	await stop();
}
assert.deepEqual(errors, []);
console.log('news in the conversation: ok');
