// Photos in a room, in headful Chromium with the real service worker and the real message components:
// only those near the screen are loaded, a second visit sends no bytes, a removed photo is gone, and
// an encrypted picture is decrypted once. A photo with a small copy shows that one until it is opened,
// and when an encrypted photo itself did not load, the person is told so.
// The files come over a line of 20 Mbit/s.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { crc32, deflateSync } from 'node:zlib';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { chromium } from 'playwright';
import { appPage, createServer } from './browser-check-setup.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const scratch = await mkdtemp('/tmp/wabi-photo-loading-');
const PHOTOS = 40;
const LINE = 20_000_000 / 8;

/** A picture of noise, which no compression makes smaller: 600 × 400, 720 kB. With noise in one row of `every`, about that part of it. */
function noise(width, height, every = 1) {
	const chunk = (type, data) => {
		const body = Buffer.concat([Buffer.from(type), data]), head = Buffer.alloc(4), end = Buffer.alloc(4);
		head.writeUInt32BE(data.length); end.writeUInt32BE(crc32(body));
		return Buffer.concat([head, body, end]);
	};
	const header = Buffer.alloc(13);
	header.writeUInt32BE(width, 0); header.writeUInt32BE(height, 4); header.set([8, 2, 0, 0, 0], 8);
	const rows = Buffer.concat(Array.from({ length: height }, (_, row) => Buffer.concat([Buffer.from([0]), row % every ? Buffer.alloc(width * 3) : randomBytes(width * 3)])));
	return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), chunk('IDAT', deflateSync(rows, { level: every === 1 ? 0 : 1 })), chunk('IEND', Buffer.alloc(0))]);
}
const photo = noise(600, 400);
const small = noise(600, 400, 7);

const entry = `
import '${appPage}';
import { mount, unmount } from 'svelte';
import Photos from '/src/lib/components/message/MessageFileContent.svelte';
import { forgetMediaCopies } from '/src/lib/fileLinks/mediaCopies.ts';
import { makeSmallCopy } from '/src/lib/components/chat/smallCopy.ts';
const noop = () => {};
const room = document.querySelector('#room');
let shown = [];
const sealed = (fileId) => ({ scheme: 'dm-e2ee-v1', iv: 'aXY=', fileId, epoch: 1, mimeType: 'image/png' });
window.opened = [];
/** A drawn "photo" of 12 megapixels, as a phone sends it, and what the app makes of it. */
window.copy = async (type, seeThrough = false) => {
	const canvas = Object.assign(document.createElement('canvas'), { width: 4000, height: 3000 });
	const draw = canvas.getContext('2d');
	if (!seeThrough) {
		const sky = draw.createLinearGradient(0, 0, 4000, 3000);
		for (const [at, color] of [[0, '#6af'], [0.5, '#fc9'], [1, '#253']]) sky.addColorStop(at, color);
		draw.fillStyle = sky;
		draw.fillRect(0, 0, 4000, 3000);
	}
	for (let index = 0; index < 30000; index += 1) { draw.fillStyle = 'hsl(' + (index * 37) % 360 + ' 40% 50%)'; draw.fillRect((index * 7919) % 4000, (index * 104729) % 3000, 40, 9); }
	const file = new File([await new Promise((resolve) => canvas.toBlob(resolve, type, 0.92))], 'photo', { type });
	const made = await makeSmallCopy(file);
	const picture = made && await createImageBitmap(made.blob);
	return { photo: file.size, copy: made?.blob.size, type: made?.blob.type, width: made?.width, height: made?.height, drawn: picture && [picture.width, picture.height] };
};
window.leave = () => { for (const view of shown) unmount(view); shown = []; room.textContent = ''; };
window.enter = (kind) => {
	for (let index = 0; index < ${PHOTOS}; index += 1) {
		const row = room.appendChild(document.createElement('div'));
		row.className = 'row';
		const name = kind + index + '.png';
		if (kind === 'plain') { const image = row.appendChild(new Image()); image.src = '/uploads/' + name; continue; }
		const message = { id: name, user: 'iris', timestamp: 1, type: 'file', text: '', fileUrl: '/uploads/' + name, fileName: name, fileSize: ${photo.length},
			...(kind.startsWith('sealed') && { attachmentEncryption: sealed(name) }),
			...(kind.endsWith('copied') && { smallCopy: { width: 600, height: 400, ...(kind.startsWith('sealed') && { encryption: sealed('small-' + name) }) } }) };
		shown.push(mount(Photos, { target: row, props: { message, currentChannel: 'dm-1', albumAnnouncement: null, albumAnnouncementUploadName: null,
			onHandleAlbumActivate: noop, onHandleAlbumAnnouncementKeydown: noop, onTriggerAlbumUpload: noop, onOpenAlbumPanel: noop, onOpenAlbumPreview: noop,
			onEnlargeImage: (url) => { window.opened.push(url); }, onEnlargeVideo: noop, onOpenBlendImportSettings: noop, onDownloadAttachment: noop, onImageContextMenu: noop } }));
	}
};
window.forget = forgetMediaCopies;
window.ready = true;
`;

const files = new Map(); // name -> what was asked for it
const refused = new Set();
/** Files the server lost, and nobody deleted. */
const lost = new Set();
let sent = 0, free = 0;
/** While this waits, no file is answered; while `whole` waits, no file but small copies. */
let answers = Promise.resolve(), whole = Promise.resolve();
/** Files the server fails at for now, small copies aside. */
const failing = new Set();
const reset = () => { files.clear(); sent = 0; };
/** Like app_router.rs: refusals, then 304, then the bytes; all files share one line. */
async function upload(request, response) {
	const { pathname, search } = new URL(request.url, 'http://wabi.test');
	const name = pathname.split('/').pop(), copied = search.endsWith('size=small');
	const bytes = copied ? small : photo, asked = copied ? `${name} small` : name;
	files.set(asked, [...(files.get(asked) ?? []), request.method]);
	await answers;
	if (!copied) await whole;
	if (!copied && failing.has(name)) return response.writeHead(500).end();
	if (refused.has(name)) return response.writeHead(410).end('File has been revoked');
	if (lost.has(name)) return response.writeHead(404, { 'x-wabi-file': 'lost' }).end('This file is not on the server any more');
	const etag = `"${copied ? 'small' : 'sha256'}-${name}"`;
	const headers = { 'content-type': 'image/png', 'cache-control': 'private, no-cache', etag, vary: 'origin' };
	if (request.headers['if-none-match'] === etag) return response.writeHead(304, headers).end();
	response.writeHead(200, { ...headers, 'content-length': bytes.length });
	if (request.method === 'HEAD') return response.end();
	for (let at = 0; at < bytes.length && !response.destroyed; at += 65_536) {
		const piece = bytes.subarray(at, at + 65_536);
		free = Math.max(free, performance.now()) + piece.length / LINE * 1000;
		await new Promise((resolve) => setTimeout(resolve, free - performance.now()));
		response.write(piece);
		sent += piece.length;
	}
	response.end();
}

const plugin = {
	name: 'photo-loading-fixture', enforce: 'pre',
	resolveId(id, from) {
		if (id === '/photo-entry.js' || id === '$app/environment') return `\0${id}`;
		// The keys of a room come from a server; what is checked here is how often a picture is decrypted.
		if (/(^\$lib|\/lib)\/e2ee(\.ts)?$/.test(id) && /E2eeImage\.svelte|smallCopy\.ts/.test(from ?? '')) return '\0decrypt';
	},
	load(id) {
		if (id === '\0/photo-entry.js') return entry;
		if (id === '\0$app/environment') return 'export const browser = true, dev = true, building = false, version = "check";';
		if (id === '\0decrypt') return 'export async function decryptAttachmentBlob(room, blob) { window.decrypted = (window.decrypted ?? 0) + 1; return new Blob([blob], { type: "image/png" }); } export const encryptAttachmentForChannel = null;';
	},
	configureServer(server) {
		server.middlewares.use(async (request, response, next) => {
			const { pathname } = new URL(request.url, 'http://wabi.test');
			if (pathname.startsWith('/uploads/')) return upload(request, response);
			if (pathname === '/sw.js') {
				const worker = await readFile(`${root}static/sw.js`, 'utf8');
				response.setHeader('Content-Type', 'text/javascript');
				return response.end(worker.replace("const BUILD_ID = 'unversioned';", "const BUILD_ID = 'check';").replace('const APP_PRECACHE_URLS = [];', "const APP_PRECACHE_URLS = ['/kept.js'];"));
			}
			if (['/kept.js', '/offline.html', '/manifest.webmanifest', '/favicon.png', '/wabi-logo-boot.webp'].includes(pathname)) return response.end('kept');
			// The worker takes only the start page of its own version.
			if (pathname === '/') return response.setHeader('Content-Type', 'text/html').end('<!doctype html><meta name="wabi-version" content="check">');
			if (pathname !== '/photos') return next();
			response.setHeader('Content-Type', 'text/html');
			response.end(`<!doctype html><html><head><style>body { margin: 0 } #room { height: 700px; overflow-y: auto } .row { padding: 8px }</style></head>
				<body><div id="room"></div><script>sessionStorage.setItem('wabi.serverUrlSession', location.origin)</script><script type="module" src="/photo-entry.js"></script></body></html>`);
		});
	}
};

let browser, vite;
try {
	vite = await createServer({ root, configFile: false, cacheDir: `${scratch}/vite-cache`, plugins: [plugin, svelte({ configFile: false })], server: { host: '127.0.0.1', port: 0, open: false } });
	await vite.listen();
	browser = await chromium.launch({ headless: false, executablePath: process.env.WABI_SMOKE_CHROMIUM_PATH });
	const page = await browser.newPage({ viewport: { width: 1000, height: 760 } });
	page.setDefaultTimeout(60_000); page.setDefaultNavigationTimeout(90_000);
	const errors = [];
	page.on('pageerror', (error) => errors.push(error.message));
	const visit = async () => {
		await page.goto(`http://127.0.0.1:${vite.httpServer.address().port}/photos`);
		await page.waitForFunction(() => window.ready, null, { timeout: 90_000 });
	};
	/** Opens the room; how long until every photo on the screen is there, in ms. */
	const enter = async (kind) => {
		reset();
		const started = performance.now();
		await page.evaluate((kind) => window.enter(kind), kind);
		await allShown();
		return Math.round(performance.now() - started);
	};
	const allShown = () => page.waitForFunction(() => {
		const room = document.querySelector('#room').getBoundingClientRect();
		const rows = [...document.querySelectorAll('.row')].filter((row) => { const box = row.getBoundingClientRect(); return box.bottom > room.top && box.top < room.bottom; });
		return rows.length > 0 && rows.every((row) => { const image = row.querySelector('img'); return image?.complete && image.naturalWidth === 600; });
	});
	const settled = async () => { for (let before = -1; before !== sent + files.size;) { before = sent + files.size; await page.waitForTimeout(700); } };
	const kept = () => page.evaluate(async () => (await (await caches.open('media-cache-v5')).keys()).map(({ url }) => new URL(url).pathname + new URL(url).search));
	const numbers = {};

	// As it was: no worker copies, every photo at once.
	await visit();
	numbers.before = { ms: await enter('plain') };
	await settled();
	assert.equal(files.size, PHOTOS, 'control: without waiting, every photo is asked for');
	numbers.before.sent = sent;

	await page.evaluate(async () => {
		await navigator.serviceWorker.register('/sw.js');
		await navigator.serviceWorker.ready;
	});
	await visit();
	assert.equal(await page.evaluate(() => Boolean(navigator.serviceWorker.controller)), true, 'the worker answers for the page');

	numbers.first = { ms: await enter('photo') };
	await settled();
	numbers.first.sent = sent;
	numbers.first.photos = files.size;
	assert.ok(files.size >= 3 && files.size <= PHOTOS / 2, `${files.size} of ${PHOTOS} photos loaded for one screen`);
	// Far down, those are loaded as well.
	await page.evaluate(() => { const room = document.querySelector('#room'); room.scrollTop = room.scrollHeight; });
	await allShown();
	await settled();

	// The next visit: asked for each, sent none.
	await visit();
	numbers.again = { ms: await enter('photo') };
	await settled();
	numbers.again.sent = sent;
	assert.ok(files.size >= 3, 'the server is asked for each photo again');
	assert.equal(sent, 0, 'an unchanged photo is not sent again');
	// Seen before in this window: it takes its own room at once.
	await page.evaluate(() => window.leave());
	const heights = await page.evaluate(() => { window.enter('photo'); return [...document.querySelectorAll('.inline-image')].slice(0, 2).map((image) => Math.round(image.getBoundingClientRect().height)); });
	await allShown();
	const final = await page.evaluate(() => [...document.querySelectorAll('.inline-image')].slice(0, 2).map((image) => Math.round(image.getBoundingClientRect().height)));
	assert.ok(heights.every((height, index) => Math.abs(height - final[index]) <= 2), `room kept ${heights}, needed ${final}`);

	// Lost by the server, and not deleted by anybody: whoever has a copy keeps it and sees it.
	lost.add('photo0.png');
	await visit();
	await enter('photo');
	await settled();
	assert.ok((await kept()).includes('/uploads/photo0.png'), 'the copy of a photo that the server lost stays');
	lost.clear();

	// Removed on the server: gone from the page and from this browser.
	refused.add('photo0.png');
	await visit();
	await page.evaluate(() => window.enter('photo'));
	await page.waitForFunction(() => { const image = document.querySelector('.inline-image'); return image.complete && image.naturalWidth === 0; });
	await settled();
	assert.ok(!(await kept()).includes('/uploads/photo0.png'), 'the copy of a removed photo is deleted');
	assert.ok((await kept()).includes('/uploads/photo1.png'));
	await page.evaluate(() => window.forget(['/uploads/photo1.png']));
	await page.waitForTimeout(300);
	assert.ok(!(await kept()).includes('/uploads/photo1.png'), 'a deleted message takes its copy along');
	await page.evaluate(() => window.forget());
	await page.waitForTimeout(300);
	assert.deepEqual(await kept(), [], 'a sign-out leaves no copy');
	await page.evaluate(() => window.leave());

	// Encrypted: near the screen only, and decrypted once.
	await enter('sealed');
	await settled();
	const once = await page.evaluate(() => window.decrypted);
	assert.ok(once >= 2 && once <= PHOTOS / 2, `${once} of ${PHOTOS} encrypted pictures decrypted for one screen`);
	await page.evaluate(() => window.leave());
	const waiting = await page.evaluate(() => { window.enter('sealed'); return Math.round(document.querySelector('.e2ee-loading').getBoundingClientRect().height); });
	assert.ok(Math.abs(waiting - final[0]) <= 2, `an encrypted picture seen before kept ${waiting}, needed ${final[0]}`);
	await allShown();
	await page.evaluate(() => window.leave());
	numbers.sealedAgain = { ms: await enter('sealed') };
	await settled();
	assert.equal(await page.evaluate(() => window.decrypted), once, 'coming back decrypts nothing again');
	assert.equal(sent, 0, 'and loads nothing again');
	assert.deepEqual([...new Set([...files.values()].flat())], ['HEAD'], 'but asks the server for each');
	await page.evaluate(() => window.leave());
	refused.add('sealed0.png');
	await page.evaluate(() => window.enter('sealed'));
	await page.locator('.row').first().locator('.e2ee-fallback').waitFor();

	await page.evaluate(() => { window.leave(); window.forget(); });
	refused.clear();
	await page.waitForTimeout(300);

	// With small copies: a first visit sends those only, and the photo comes when it is opened.
	await visit();
	numbers.copied = { ms: await enter('copied') };
	await settled();
	numbers.copied.sent = sent;
	numbers.copied.photos = files.size;
	assert.ok([...files.keys()].every((name) => name.endsWith(' small')), `a full photo was loaded: ${[...files.keys()]}`);
	assert.ok(numbers.copied.sent < numbers.first.sent / 3, `${numbers.copied.sent} bytes with copies, ${numbers.first.sent} without`);
	await page.locator('.inline-image').first().click();
	assert.ok((await page.evaluate(() => window.opened.pop())).endsWith('/uploads/copied0.png'), 'a tap opens the photo itself');
	// The next visit keeps its room from the start, as the message says how large the photo is.
	await visit();
	// Measured in the second frame, while no photo is there yet: what keeps the room starts just after mounting.
	let answer;
	answers = new Promise((resolve) => { answer = resolve; });
	const [told, there] = await page.evaluate(async () => {
		window.enter('copied');
		for (let frame = 0; frame < 2; frame += 1) await new Promise(requestAnimationFrame);
		const image = document.querySelector('.inline-image');
		return [Math.round(image.getBoundingClientRect().height), image.naturalWidth];
	});
	answer();
	assert.equal(there, 0, 'control: the photo is not there yet');
	assert.ok(Math.abs(told - final[0]) <= 2, `room kept ${told}, needed ${final[0]}`);
	await allShown();
	assert.ok((await kept()).includes('/uploads/copied0.png?size=small'));
	refused.add('copied0.png');
	await visit();
	await page.evaluate(() => window.enter('copied'));
	await page.waitForFunction(() => { const image = document.querySelector('.inline-image'); return image.complete && image.naturalWidth === 0; });
	await settled();
	assert.ok(!(await kept()).some((path) => path.startsWith('/uploads/copied0.png')), 'the copy of a removed photo is deleted');

	// Encrypted: the copy first, then the photo behind it, opened or not. Opening one asks the server for nothing.
	await visit();
	let deliver;
	whole = new Promise((resolve) => { deliver = resolve; });
	failing.add('sealedcopied1.png');
	numbers.sealedCopied = { ms: await enter('sealedcopied') };
	await settled();
	const asked = () => [...files.keys()].map((name) => `${name} ${files.get(name).length}`);
	const wholes = () => [...files.keys()].filter((name) => !name.endsWith(' small'));
	const order = [...files.keys()];
	assert.equal(wholes().length, 2, `two photos at a time: ${order}`);
	assert.ok(order.slice(0, -2).every((name) => name.endsWith(' small')), `copies come first: ${order}`);
	// Opened before it is there, and while it still waits in line: it does not jump the line.
	const early = await page.evaluate((loading) => [...document.querySelectorAll('.row')].findIndex((row, index) => index !== 1 && row.querySelector('.inline-image') && !loading.includes('sealedcopied' + index + '.png')), wholes());
	assert.ok(early >= 0);
	// The click may scroll another row into view, which then asks for its own small copy.
	const ofTheTap = () => asked().filter((one) => !one.includes(' small ') || one.startsWith(`sealedcopied${early}.`));
	const before = ofTheTap();
	await page.locator('.inline-image').nth(early).click();
	await page.waitForTimeout(500);
	assert.deepEqual(ofTheTap(), before, 'an early tap asks for nothing');
	assert.equal(await page.evaluate(() => window.opened.length), 0);
	deliver();
	await page.waitForFunction(() => window.opened.length === 1);
	const openedSize = () => page.evaluate(async () => (await fetch(window.opened.pop())).blob().then(({ size }) => size));
	assert.equal(await openedSize(), photo.length, 'it opens the photo itself once that is there');
	await settled();
	const copiesAsked = [...files.keys()].filter((name) => name.endsWith(' small')).map((name) => name.replace(' small', ''));
	assert.deepEqual(wholes().sort(), copiesAsked.sort(), 'every photo whose copy is shown is loaded');
	numbers.sealedCopied.sent = sent;
	const decrypted = await page.evaluate(() => window.decrypted), quiet = asked();
	const said = page.getByText('This is a small copy of it.');
	for (const [index, size] of [[0, photo.length], [0, photo.length], [1, small.length]]) {
		assert.equal(await said.count(), 0, 'nobody is told that the photo itself is a copy');
		await page.locator('.inline-image').nth(index).click();
		await page.waitForFunction(() => window.opened.length === 1);
		assert.equal(await openedSize(), size, index ? 'one that did not load opens as its copy' : 'a tap opens the photo itself');
	}
	await said.waitFor();
	await page.waitForTimeout(300);
	assert.deepEqual(asked().filter((name) => !name.startsWith('sealedcopied1.png')), quiet.filter((name) => !name.startsWith('sealedcopied1.png')), 'opening photos asks for nothing');
	assert.equal(await page.evaluate(() => window.decrypted), decrypted);
	// The one that failed comes by itself, not because it was opened.
	failing.clear();
	await page.waitForFunction((count) => window.decrypted === count, decrypted + 1, { timeout: 40_000 });

	// What the sender's app makes of a photo.
	numbers.made = await page.evaluate(() => window.copy('image/jpeg'));
	assert.deepEqual([numbers.made.type, numbers.made.width, numbers.made.height, numbers.made.drawn], ['image/webp', 960, 720, [960, 720]]);
	assert.ok(numbers.made.copy <= 500 * 1024 && numbers.made.copy < numbers.made.photo / 4, JSON.stringify(numbers.made));
	assert.equal((await page.evaluate(() => window.copy('image/png', true))).type, 'image/webp', 'a see-through picture stays one');

	assert.deepEqual(errors, []);
	console.log(JSON.stringify(numbers));
	console.log('PASS photos: near the screen only, small copies first, no bytes twice, removed ones gone, encrypted ones decrypted once and opened without asking');
} finally {
	await browser?.close();
	await vite?.close();
	await rm(scratch, { recursive: true, force: true });
}
