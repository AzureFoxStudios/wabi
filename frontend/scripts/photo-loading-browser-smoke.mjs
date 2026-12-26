// Photos in a room, in headful Chromium with the real service worker and the real message components:
// only those near the screen are loaded, a second visit sends no bytes, a removed photo is gone, and
// an encrypted picture is decrypted once. The files come over a line of 20 Mbit/s.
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

/** A picture of noise, which no compression makes smaller: 600 × 400, 720 kB. */
function noise(width, height) {
	const chunk = (type, data) => {
		const body = Buffer.concat([Buffer.from(type), data]), head = Buffer.alloc(4), end = Buffer.alloc(4);
		head.writeUInt32BE(data.length); end.writeUInt32BE(crc32(body));
		return Buffer.concat([head, body, end]);
	};
	const header = Buffer.alloc(13);
	header.writeUInt32BE(width, 0); header.writeUInt32BE(height, 4); header.set([8, 2, 0, 0, 0], 8);
	const rows = Buffer.concat(Array.from({ length: height }, () => Buffer.concat([Buffer.from([0]), randomBytes(width * 3)])));
	return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), chunk('IDAT', deflateSync(rows, { level: 0 })), chunk('IEND', Buffer.alloc(0))]);
}
const photo = noise(600, 400);

const entry = `
import '${appPage}';
import { mount, unmount } from 'svelte';
import Photos from '/src/lib/components/message/MessageFileContent.svelte';
import { forgetMediaCopies } from '/src/lib/fileLinks/mediaCopies.ts';
const noop = () => {};
const room = document.querySelector('#room');
let shown = [];
window.leave = () => { for (const view of shown) unmount(view); shown = []; room.textContent = ''; };
window.enter = (kind) => {
	for (let index = 0; index < ${PHOTOS}; index += 1) {
		const row = room.appendChild(document.createElement('div'));
		row.className = 'row';
		const name = kind + index + '.png';
		if (kind === 'plain') { const image = row.appendChild(new Image()); image.src = '/uploads/' + name; continue; }
		const message = { id: name, user: 'iris', timestamp: 1, type: 'file', text: '', fileUrl: '/uploads/' + name, fileName: name, fileSize: ${photo.length},
			...(kind === 'sealed' && { attachmentEncryption: { scheme: 'dm-e2ee-v1', iv: 'aXY=', fileId: name, epoch: 1, mimeType: 'image/png' } }) };
		shown.push(mount(Photos, { target: row, props: { message, currentChannel: 'dm-1', albumAnnouncement: null, albumAnnouncementUploadName: null,
			onHandleAlbumActivate: noop, onHandleAlbumAnnouncementKeydown: noop, onTriggerAlbumUpload: noop, onOpenAlbumPanel: noop, onOpenAlbumPreview: noop,
			onEnlargeImage: noop, onEnlargeVideo: noop, onOpenBlendImportSettings: noop, onDownloadAttachment: noop, onImageContextMenu: noop } }));
	}
};
window.forget = forgetMediaCopies;
window.ready = true;
`;

const files = new Map(); // name -> what was asked for it
const refused = new Set();
let sent = 0, free = 0;
const reset = () => { files.clear(); sent = 0; };
/** Like app_router.rs: refusals, then 304, then the bytes; all files share one line. */
async function upload(request, response) {
	const name = new URL(request.url, 'http://wabi.test').pathname.split('/').pop();
	files.set(name, [...(files.get(name) ?? []), request.method]);
	if (refused.has(name)) return response.writeHead(410).end('File has been revoked');
	const etag = `"sha256-${name}"`;
	const headers = { 'content-type': 'image/png', 'cache-control': 'private, no-cache', etag, vary: 'origin' };
	if (request.headers['if-none-match'] === etag) return response.writeHead(304, headers).end();
	response.writeHead(200, { ...headers, 'content-length': photo.length });
	if (request.method === 'HEAD') return response.end();
	for (let at = 0; at < photo.length && !response.destroyed; at += 65_536) {
		const piece = photo.subarray(at, at + 65_536);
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
		if (/(^\$lib|\/lib)\/e2ee(\.ts)?$/.test(id) && from?.includes('E2eeImage.svelte')) return '\0decrypt';
	},
	load(id) {
		if (id === '\0/photo-entry.js') return entry;
		if (id === '\0$app/environment') return 'export const browser = true, dev = true, building = false, version = "check";';
		if (id === '\0decrypt') return 'export async function decryptAttachmentBlob(room, blob) { window.decrypted = (window.decrypted ?? 0) + 1; return new Blob([blob], { type: "image/png" }); }';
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
			if (['/kept.js', '/offline.html', '/manifest.webmanifest', '/favicon.png', '/wabi-logo-boot.webp', '/'].includes(pathname)) return response.end('kept');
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
	const kept = () => page.evaluate(async () => (await (await caches.open('media-cache-v5')).keys()).map(({ url }) => new URL(url).pathname));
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

	assert.deepEqual(errors, []);
	console.log(JSON.stringify(numbers));
	console.log('PASS photos: near the screen only, no bytes twice, removed ones gone, encrypted ones decrypted once');
} finally {
	await browser?.close();
	await vite?.close();
	await rm(scratch, { recursive: true, force: true });
}
