// The page's side of the private tunnel's door (`src/lib/tunnelDoor.ts`) in a real browser: every
// way a page can load something carries the key, and nothing the page can read, copy or send
// elsewhere holds it. The door is a small server here that notes each request; the real one is
// tried by scripts/desktop-tunnel-door-smoke.mjs.
import assert from 'node:assert/strict';
import { createServer as createHttp } from 'node:http';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createServer } from './browser-check-setup.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const KEY = 'c0'.repeat(32);
const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const listen = (seen) => new Promise((done) => {
	const server = createHttp((request, response) => {
		seen.push({ url: request.url, referer: request.headers.referer ?? '' });
		response.setHeader('access-control-allow-origin', '*');
		response.setHeader('access-control-allow-headers', '*');
		response.setHeader('content-type', /\.css/.test(request.url) ? 'text/css' : 'image/png');
		response.end(/\.css/.test(request.url) ? 'b{}' : PIXEL);
	});
	server.on('upgrade', (request, socket) => { seen.push({ url: request.url, referer: '' }); socket.destroy(); });
	server.listen(0, '127.0.0.1', () => done(server));
});
const atDoor = [], elsewhere = [];
const door = await listen(atDoor), other = await listen(elsewhere);
const DOOR = `http://127.0.0.1:${door.address().port}`, OTHER = `http://127.0.0.1:${other.address().port}`;
const vite = await createServer({
	root, server: { host: '127.0.0.1', port: 0, open: false }, plugins: [{
		name: 'tunnel-door-fixture', configureServer: (server) => { server.middlewares.use((request, response, next) => {
			if (request.url !== '/') return next();
			response.setHeader('content-type', 'text/html');
			response.end('<!doctype html><title>fixture</title><body></body>');
		}); }
	}]
});
let browser;
try {
	await vite.listen();
	browser = await chromium.launch({ executablePath: process.env.WABI_SMOKE_CHROMIUM_PATH || undefined });
	const context = await browser.newContext({ permissions: ['clipboard-read', 'clipboard-write'] });
	const page = await context.newPage();
	const said = [];
	// The browser's own lines about a failed load stand in its developer tools only.
	page.on('console', (message) => { if (!/^(WebSocket connection to|Failed to load resource)/.test(message.text())) said.push(message.text()); });
	await page.goto(`http://127.0.0.1:${vite.httpServer.address().port}/`);
	const read = await page.evaluate(async ({ DOOR, OTHER, KEY }) => {
		const { useDoor } = await import('/src/lib/tunnelDoor.ts');
		useDoor({ origin: DOOR, key: KEY, open: false });
		const seen = {}, body = document.body, add = (tag, change) => { const element = document.createElement(tag); change(element); body.append(element); return element; };
		const settled = (ask) => ask.then((answer) => answer, () => null);
		seen.fetch = (await fetch(`${DOOR}/fetch`)).url;
		seen.request = (await fetch(new Request(`${DOOR}/request`))).url;
		await fetch(`${DOOR}/posted`, { method: 'POST', body: 'x', headers: { 'content-type': 'application/json' } });
		await fetch(new Request(`${DOOR}/request-body`, { method: 'POST', body: 'words' }));
		await new Promise((done) => { const xhr = new XMLHttpRequest(); xhr.open('GET', `${DOOR}/xhr`); xhr.onloadend = () => { seen.xhr = xhr.responseURL; done(); }; xhr.send(); });
		await new Promise((done) => { const socket = new WebSocket(`${DOOR.replace('http', 'ws')}/socket`); seen.socket = socket.url; socket.onclose = done; });
		const image = add('img', (element) => { element.src = `${DOOR}/img-property`; }); await settled(image.decode()); seen.img = [image.src, image.currentSrc, image.getAttribute('src'), image.attributes[0].value, image.outerHTML];
		await settled(add('img', (element) => element.setAttribute('src', `${DOOR}/img-attribute`)).decode());
		await settled(add('img', (element) => { element.srcset = `${DOOR}/img-srcset 1x`; }).decode());
		await settled(new Promise((done) => { const fresh = new Image(); fresh.onload = fresh.onerror = done; fresh.src = `${DOOR}/new-image`; }));
		for (const [tag, name] of [['video', 'src'], ['video', 'poster'], ['audio', 'src']]) add(tag, (element) => { element.preload = 'auto'; element[name] = `${DOOR}/${tag}-${name}`; });
		add('audio', (element) => { element.preload = 'auto'; const source = document.createElement('source'); source.src = `${DOOR}/source-src`; element.append(source); });
		add('div', (element) => { element.innerHTML = `<table><tr><td><img src="${DOOR}/inner-html"></td></tr></table><p>${DOOR}/words</p>`; seen.inner = [element.innerHTML, element.textContent]; });
		const template = document.createElement('template'); template.innerHTML = `<img src="${DOOR}/template"><i style="background:url('${DOOR}/template-style')">.</i>`; body.append(document.importNode(template.content, true));
		const styled = add('div', (element) => { element.style.cssText = `width:9px;height:9px;background-image:url("${DOOR}/style-text")`; }); seen.style = [styled.style.cssText, styled.getAttribute('style')];
		add('div', (element) => { element.style.cssText = 'width:9px;height:9px'; element.style.setProperty('background', `url(${DOOR}/style-property)`); });
		add('div', (element) => element.setAttribute('style', `width:9px;height:9px;background:url(${DOOR}/style-attribute)`));
		document.documentElement.style.setProperty('--wall', `url('${DOOR}/style-variable')`); seen.variable = document.documentElement.style.getPropertyValue('--wall');
		add('div', (element) => { element.style.cssText = 'width:9px;height:9px;background:var(--wall)'; });
		document.head.append(Object.assign(document.createElement('link'), { rel: 'stylesheet', href: `${DOOR}/link.css` }));
		const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg'), drawn = document.createElementNS('http://www.w3.org/2000/svg', 'image');
		drawn.setAttribute('href', `${DOOR}/svg-image`); drawn.setAttribute('width', 9); drawn.setAttribute('height', 9); svg.append(drawn); body.append(svg); seen.svg = new XMLSerializer().serializeToString(svg);
		const link = add('a', (element) => { element.href = `${DOOR}/link`; element.textContent = 'link'; }); seen.link = [link.href, link.outerHTML];
		const keyed = `${DOOR}/_wabi-tunnel/${KEY}/x`;
		await settled(fetch(`${OTHER}/fetch?from=${keyed}`, { method: 'POST', body: keyed }));
		await settled(add('img', (element) => { element.src = `${OTHER}/img?u=${DOOR}/nested`; }).decode());
		await navigator.clipboard.writeText(keyed); seen.clipboard = await navigator.clipboard.readText();
		await new Promise((done) => setTimeout(done, 1200));
		return seen;
	}, { DOOR, OTHER, KEY });
	const wanted = ['fetch', 'request', 'request-body', 'posted', 'xhr', 'socket', 'img-property', 'img-attribute', 'img-srcset', 'new-image', 'video-src', 'video-poster', 'audio-src', 'source-src', 'inner-html', 'template', 'template-style', 'style-text', 'style-property', 'style-attribute', 'style-variable', 'link.css', 'svg-image'];
	assert.deepEqual(atDoor.filter(({ url }) => !url.startsWith(`/_wabi-tunnel/${KEY}/`)), [], 'a request came without the key');
	assert.deepEqual(wanted.filter((name) => !atDoor.some(({ url }) => url === `/_wabi-tunnel/${KEY}/${name}`)), [], 'something was not asked for');
	assert.ok(!JSON.stringify(read).includes(KEY), `the page can read the key: ${JSON.stringify(read)}`);
	assert.ok(read.img.every((text) => text.includes(`${DOOR}/img-property`)));
	assert.ok(elsewhere.length >= 2 && !JSON.stringify(elsewhere).includes(KEY), JSON.stringify(elsewhere));
	assert.ok(!said.join().includes('_wabi-tunnel'), 'the page wrote the key to its log');

	// What the browser copies by itself.
	await page.evaluate(() => { const range = document.createRange(); range.selectNodeContents(document.body); getSelection().addRange(range); });
	await page.keyboard.press('Control+C');
	const copied = await page.evaluate(async () => Promise.all((await navigator.clipboard.read())[0].types.map(async (type) => (await (await navigator.clipboard.read())[0].getType(type)).text())));
	assert.ok(copied.join().includes('img-property') && !copied.join().includes(KEY), 'a copied selection holds the key');
	const dragged = await page.evaluate(() => { const data = new DataTransfer(), image = document.querySelector('img'); image.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: data })); return [...data.types].map((type) => data.getData(type)).join(); });
	assert.ok(dragged.includes('img-property') && !dragged.includes(KEY), 'a dragged picture holds the key');
	assert.ok(await page.evaluate(() => !document.querySelector('img').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))), 'the browser menu would copy the loaded address');
	console.log(`PASS the tunnel door in a page: ${wanted.length} ways to load`);
} finally {
	await browser?.close();
	await vite.close();
	for (const server of [door, other]) { server.closeAllConnections(); server.close(); }
}
