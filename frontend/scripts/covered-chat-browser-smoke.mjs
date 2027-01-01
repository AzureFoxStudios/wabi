// Covered pictures where people write: in a chat (one picture, several, a film, a GIF, an emoji), and
// between ||marks|| in a message, a forum post, a wiki page and the Reader. It counts what the browser
// fetches: nothing of them until somebody presses, and then only what was pressed. In the real app,
// against an empty server of its own, with made-up people and pictures.
// Run from frontend, after a static build: node scripts/covered-chat-browser-smoke.mjs
// WABI_SPOILER_SHOTS=<folder> keeps pictures of the screen there.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { io } from 'socket.io-client';
import { emptyServer } from './disposable-server.mjs';
import { waitForAppShell } from './smoke-shell.mjs';

const { origin, stop } = await emptyServer();
async function call(path, method = 'GET', body, person, headers) {
	const bytes = body instanceof Uint8Array;
	const response = await fetch(`${origin}/api${path}`, {
		method, headers: { ...(bytes ? {} : { 'Content-Type': 'application/json' }), ...(person ? { Authorization: `Bearer ${person.accessToken}` } : {}), ...headers },
		body: bytes ? body : body ? JSON.stringify(body) : undefined
	});
	const text = await response.text();
	assert.ok(response.ok, `${method} ${path}: ${response.status} ${text}`);
	return text ? JSON.parse(text) : null;
}
const register = (username) => call('/auth/register', 'POST', { username, password: 'Disposable-Cover-2026!' });
const browser = await chromium.launch({ headless: process.env.WABI_SMOKE_HEADLESS === '1', executablePath: process.env.WABI_SMOKE_CHROMIUM_PATH });
const errors = [];
let shots = 0;
const picture = async (page, name) => {
	if (process.env.WABI_SPOILER_SHOTS) await page.screenshot({ path: `${process.env.WABI_SPOILER_SHOTS}/chat-cover-${++shots}-${name}.png` });
};

/** A picture in one colour with a circle, and half a second of a moving square. */
const paint = async (page, hue) => Buffer.from(await page.evaluate((hue) => {
	const canvas = Object.assign(document.createElement('canvas'), { width: 480, height: 320 }), pen = canvas.getContext('2d');
	pen.fillStyle = `hsl(${hue} 60% 45%)`; pen.fillRect(0, 0, 480, 320);
	pen.fillStyle = `hsl(${hue + 40} 90% 80%)`; pen.beginPath(); pen.arc(240, 160, 90, 0, 7); pen.fill();
	return canvas.toDataURL('image/png').split(',')[1];
}, hue), 'base64');
const film = async (page) => Buffer.from(await page.evaluate(async () => {
	const canvas = Object.assign(document.createElement('canvas'), { width: 320, height: 180 }), pen = canvas.getContext('2d');
	const recorder = new MediaRecorder(canvas.captureStream(25)), parts = [];
	recorder.ondataavailable = (event) => parts.push(event.data);
	const ended = new Promise((done) => { recorder.onstop = done; });
	recorder.start();
	for (let step = 0; step < 14; step++) { pen.fillStyle = '#274'; pen.fillRect(0, 0, 320, 180); pen.fillStyle = '#fc6'; pen.fillRect(step * 20, 60, 60, 60); await new Promise((done) => setTimeout(done, 40)); }
	recorder.stop(); await ended;
	return [...new Uint8Array(await new Blob(parts).arrayBuffer())];
}));
async function upload(person, channelId, fileName, body) {
	const { uploadId, uploadToken } = await call('/upload/resumable/init', 'POST', { fileName, fileSize: body.length, mimeType: fileName.endsWith('webm') ? 'video/webm' : 'image/png', channelId }, person);
	await call(`/upload/resumable/chunk?uploadId=${uploadId}&offset=0`, 'PUT', body, person, { 'x-upload-token': uploadToken });
	return { fileUrl: (await call('/upload/resumable/complete', 'POST', { uploadId, uploadToken }, person)).fileUrl, fileName, fileSize: body.length };
}
async function signedIn(person, viewport = { width: 1280, height: 900 }) {
	const page = await (await browser.newContext({ viewport })).newPage();
	page.setDefaultTimeout(20000);
	page.on('pageerror', (error) => errors.push(error.message));
	const asked = listen(page);
	await page.addInitScript(({ origin, person }) => {
		const scope = encodeURIComponent(origin);
		sessionStorage.setItem(`wabi_auth_token:${scope}`, person.accessToken);
		localStorage.setItem(`wabi_username:${scope}`, person.user.username);
		localStorage.setItem(`wabi_db_user_id:${scope}`, String(person.user.id));
		localStorage.setItem('notificationsEnabled', 'false');
	}, { origin, person });
	await page.goto(origin);
	await waitForAppShell(page);
	return Object.assign(page, { asked });
}
/** Every uploaded file this browser asks for, by anybody in it, from its first moment. */
function listen(page) {
	const asked = [];
	page.context().on('request', (request) => { const url = new URL(request.url()); if (url.pathname.startsWith('/uploads/')) asked.push(url.pathname); });
	return asked;
}
const COVER = '.spoiler[data-spoiler="true"]:not(.revealed)';
/** What was fetched of these files, once every cover was in view. */
async function fetchedOf(page, asked, files) {
	for (const cover of await page.locator(COVER).all()) await cover.scrollIntoViewIfNeeded();
	await page.waitForTimeout(900);
	return files.filter((file) => asked.includes(file.fileUrl)).map((file) => file.fileName);
}
const openRoom = async (page, name) => {
	const channels = page.locator('.mobile-bottom-nav .mnav-tab[data-nav="channels"]');
	if (await channels.isVisible()) await channels.click();
	await page.getByRole('button', { name: new RegExp(`\\b${name}\\b`) }).first().click();
};

try {
	const [owner, reader] = [await register('cover_owner'), await register('cover_reader')];
	const makeRoom = async (name, channel_type, more = {}) => {
		const made = await call('/channels', 'POST', { name, channel_type, ...more }, owner), id = made.id ?? made.channel.id;
		await call(`/channels/${id}/join`, 'POST', undefined, reader);
		return id;
	};
	const room = await makeRoom('cinema', 'text');
	const page = await signedIn(reader), { asked } = page;
	let hue = 0;
	const made = async (...names) => Promise.all(names.map(async (name) => upload(owner, room, name, name.endsWith('webm') ? await film(page) : await paint(page, (hue += 47)))));

	const [open, alone, first, second, clip, short, moving, joy, inWords, beside, inPost, inWiki, inLong] = await made('open.png', 'alone.png',
		'first.png', 'second.png', 'clip.webm', 'short.webm', 'moving.png', 'joy.png', 'inwords.png', 'beside.png', 'inpost.png', 'inwiki.png', 'inlong.png');
	const socket = io(origin, { reconnection: false, transports: ['websocket'], auth: { token: owner.accessToken } });
	await new Promise((done, failed) => { socket.once('connect_error', failed); socket.once('connect', () => socket.emit('join', owner.user.username)); socket.once('init', done); });
	const say = (message) => new Promise((done, failed) => {
		socket.once('message-accepted', done);
		socket.once('message-error', (answer) => failed(new Error(JSON.stringify(answer))));
		socket.emit('message', { channelId: room, clientMessageId: crypto.randomUUID(), ...message });
	});
	const mark = (file) => `||![${file.fileName}](${file.fileUrl})||`;
	await say({ type: 'file', text: 'for all', ...open });
	await say({ type: 'file', text: '', isSpoiler: true, ...alone });
	await say({ type: 'file', text: '', isSpoiler: true, files: [first, second, clip] });
	await say({ type: 'file', text: '', isSpoiler: true, ...short });
	await say({ type: 'gif', text: '', isSpoiler: true, gifUrl: moving.fileUrl });
	await say({ type: 'emoji', text: '', isSpoiler: true, emojiUrl: joy.fileUrl, emojiName: 'made_up_joy' });
	await say({ type: 'text', text: `it ends like this ${mark(inWords)}` });
	// Five at once: the fourth plate lies under the "+1", and the keyboard does not stop there.
	const five = await made('five-1.png', 'five-2.png', 'five-3.png', 'five-4.png', 'five-5.png');
	await say({ type: 'text', text: `all of it ![beside](${beside.fileUrl}) is hidden`, isSpoiler: true });

	// ---- The chat --------------------------------------------------------------------------------------
	await openRoom(page, 'cinema');
	const covers = page.locator(`.messages-pane .message ${COVER}`);
	await covers.nth(8).waitFor();
	const chat = [alone, first, second, clip, short, moving, joy, inWords, beside];
	assert.deepEqual(await fetchedOf(page, asked, [open]), ['open.png'], 'an open picture is fetched');
	assert.deepEqual(await fetchedOf(page, asked, chat), [], 'nothing of a covered one is');
	assert.equal(await page.locator('.messages-pane').locator('.media-cover img, .media-cover video').count(), 0);
	assert.doesNotMatch(await page.locator('.media-cover').evaluateAll((all) => all.map((one) => one.parentElement.outerHTML).join()), /(alone|first|second|moving|joy)\.png|(clip|short)\.webm|made_up_joy/, 'nothing on the page says what is under a cover');
	for (const box of await page.locator('.media-cover').evaluateAll((all) => all.map((one) => { const { width, height } = one.getBoundingClientRect(); return { width, height }; }))) assert.ok(box.width >= 44 && box.height >= 44, `large enough for a thumb: ${JSON.stringify(box)}`);
	await page.locator('.media-cover').first().scrollIntoViewIfNeeded();
	await picture(page, 'chat-top');
	await covers.last().scrollIntoViewIfNeeded();
	await picture(page, 'chat-end');

	/** One press on the cover of this file shows it, and fetches nothing else that is covered. */
	const opened = [];
	const press = async (file, cover, how = 'mouse') => {
		await cover.scrollIntoViewIfNeeded();
		if (how === 'mouse') await cover.click(); else { await cover.focus(); await page.keyboard.press('Enter'); }
		opened.push(file);
		await page.waitForFunction((address) => [...document.querySelectorAll('img, video')].some((one) => one.getClientRects().length && [one.currentSrc, one.src].some((src) => src?.includes(address)) && (one.naturalWidth > 0 || one.readyState > 0)), file.fileUrl);
		const left = chat.filter((other) => !opened.includes(other));
		assert.deepEqual(await fetchedOf(page, asked, left), [], `${file.fileName}: one press, one file`);
	};
	const under = (file) => page.locator(`.media-cover[data-covers$="${file.fileUrl}"]`);
	await press(alone, under(alone));
	const box = await page.locator(`img.inline-image[src*="${alone.fileUrl}"]`).boundingBox();
	assert.ok(box.width > 200, 'it is shown at its own size');
	// The keyboard opens one too, and goes on from there.
	await press(first, under(first), 'keyboard');
	assert.equal(await page.evaluate(() => document.activeElement?.dataset.covers ?? ''), await page.locator(`img[src*="${first.fileUrl}"]`).getAttribute('data-covers'));
	await press(clip, under(clip));
	await press(second, under(second));
	await press(short, under(short));
	await press(moving, page.locator('.gif-message-block .media-cover'));
	await press(joy, page.locator('.media-cover.emoji-large'));
	await press(inWords, page.locator('.message', { hasText: 'it ends like this' }).locator(COVER));
	await press(beside, page.locator('.markdown-content.spoiler:not(.revealed)'));
	assert.equal(await covers.count(), 0);
	assert.deepEqual(await page.locator('.message').first().evaluate((one) => {
		const wide = [];
		for (let box = one.parentElement; box; box = box.parentElement)
			if (box.scrollWidth > box.clientWidth + 1 && /auto|scroll/.test(getComputedStyle(box).overflowX)) wide.push([box.className, box.clientWidth, box.scrollWidth]);
		return wide;
	}), [], 'an opened picture does not push the chat sideways');
	// Hidden words close again where they stand, and an opened picture opens large instead.
	await page.locator(`img.inline-image[src*="${alone.fileUrl}"]`).click();
	await page.locator('.viewer').waitFor();
	await page.keyboard.press('Escape');
	await page.locator('.viewer').waitFor({ state: 'detached' });
	await picture(page, 'chat-open');

	// A reload covers all of them again, also on a phone.
	const phone = await signedIn(reader, { width: 390, height: 844 });
	await openRoom(phone, 'cinema');
	await phone.locator(`.messages-pane .message ${COVER}`).nth(8).waitFor();
	assert.deepEqual(await fetchedOf(phone, phone.asked, chat), []);
	assert.ok(await phone.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'nothing sticks out on a phone');
	await phone.locator('.media-cover').first().scrollIntoViewIfNeeded();
	await picture(phone, 'phone-top');
	await phone.locator('.media-cover').last().scrollIntoViewIfNeeded();
	await picture(phone, 'phone-end');

	await say({ type: 'file', text: '', isSpoiler: true, files: five });
	const under1 = page.locator('.files-gallery.has-more .last-item');
	await under1.waitFor();
	assert.equal(await under1.locator('.media-cover').evaluate((cover) => cover.inert), true);
	assert.deepEqual(await fetchedOf(page, asked, five), []);
	await under1.locator('.more-overlay').click();
	await page.locator('.media-cover').nth(4).waitFor();
	assert.equal(await page.locator('.media-cover[inert]').count(), 0);
	assert.deepEqual(await fetchedOf(page, asked, five), [], 'seeing that there are five loads none');

	// ---- Forum, wiki, Reader ---------------------------------------------------------------------------
	const open2 = async (file, place) => {
		const cover = page.locator(place).locator(COVER).first();
		await cover.waitFor();
		assert.deepEqual(await fetchedOf(page, asked, [file]), [], `${file.fileName} waits`);
		await picture(page, `${file.fileName.slice(0, -4)}-covered`);
		// Where the page has no paper of its own, it is the same plate as beside the words.
		if (place !== '.reader-document-body') assert.ok(await cover.evaluate((one) => {
			const probe = Object.assign(document.createElement('i'), { style: 'background: var(--w-sink)' });
			one.parentElement.append(probe);
			const same = getComputedStyle(one).backgroundColor === getComputedStyle(probe).backgroundColor;
			probe.remove();
			return same;
		}), `${place}: a plain dark plate`);
		const size = await cover.boundingBox();
		assert.ok(size.width >= 150 && size.height >= 120, `its cover has room: ${JSON.stringify(size)}`);
		await cover.click({ position: { x: 30, y: 30 } });
		await page.waitForFunction((address) => [...document.querySelectorAll('img')].some((one) => one.getClientRects().length && one.src.includes(address) && one.naturalWidth > 0), file.fileUrl);
		await picture(page, `${file.fileName.slice(0, -4)}-open`);
		// Closed again, it stays what it is: nobody has to wait for it twice.
		await page.locator(place).locator('.spoiler.revealed').first().locator('img').evaluate((image) => image.parentElement.closest('.spoiler').click());
		await cover.waitFor();
	};
	const forum = await makeRoom('talk', 'forum');
	await call(`/forum/${forum}/threads`, 'POST', { title: 'The ending', body: `Do not look.\n\n${mark(inPost)}` }, owner);
	await openRoom(page, 'talk');
	await page.getByText('The ending').first().click();
	await open2(inPost, '.forum-rich-body');

	const wiki = await makeRoom('handbook', 'wiki');
	await call(`/wiki/${wiki}/pages`, 'POST', { title: 'Plot', body: `What happens:\n\n${mark(inWiki)}`, orderIndex: 0 }, owner);
	await openRoom(page, 'handbook');
	// The only page of a wiki is open at once.
	await open2(inWiki, '.wiki-prose');

	await say({ type: 'text', text: `# A long story\n\n${'The train left at nine and nobody looked back. '.repeat(50)}\n\n${mark(inLong)}\n\nThe end.` });
	await openRoom(page, 'cinema');
	await page.locator('.long button').last().click();
	await open2(inLong, '.reader-document-body');

	socket.close();
	assert.deepEqual(errors, []);
	console.log('covered pictures in the chat: all steps passed');
} catch (error) {
	for (const context of browser.contexts()) for (const page of context.pages()) await picture(page, 'failed').catch(() => {});
	throw error;
} finally {
	await browser.close();
	await stop();
}
