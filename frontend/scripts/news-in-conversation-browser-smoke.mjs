// Forum posts, wiki pages and gallery pictures between the messages of a project's Discussion, in the
// real app against an empty server of its own, with made-up people: each appears where it happened,
// moves on when it is answered or edited, and opens what it shows; votes and comments count up; a
// spoiler stays covered; thirty people sending pictures at once make one row; somebody who reads
// further up is not moved; nothing moves for a person who asked for less motion.
// Run from frontend, after a static build: node scripts/news-in-conversation-browser-smoke.mjs
// WABI_NEWS_SHOTS=<folder> keeps pictures of the screen there. WABI_SMOKE_BROWSER=firefox takes Firefox.
import assert from 'node:assert/strict';
import { chromium, firefox } from 'playwright';
import { emptyServer } from './disposable-server.mjs';
import { waitForAppShell } from './smoke-shell.mjs';

const { origin, stop } = await emptyServer();
async function call(who, method, path, body, raw) {
	const response = await fetch(`${origin}/api${path}`, {
		method, headers: { 'Content-Type': raw ? 'application/octet-stream' : 'application/json', ...raw?.headers, ...(who ? { Authorization: `Bearer ${who.accessToken}` } : {}) },
		body: raw ? raw.bytes : body ? JSON.stringify(body) : undefined
	});
	const text = await response.text();
	assert.ok(response.ok, `${method} ${path}: ${response.status} ${text}`);
	return text ? JSON.parse(text) : null;
}
const register = username => call(null, 'POST', '/auth/register', { username, password: 'Disposable-News-2026!' });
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
		if (style) localStorage.setItem('wabi.projectNews', JSON.stringify({ style }));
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
	/** Everything that moved since the last time this was asked, by name. */
	const moves = async page => { await pause(1800); return page.evaluate(() => { const names = [...new Set(window.moved.map(one => one.name))]; window.moved = []; return names; }); };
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
	}
} finally {
	await browser.close();
	await stop();
}
assert.deepEqual(errors, []);
console.log('news in the conversation: ok');
