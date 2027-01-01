// 3D models and STEP/IGES/3MF drawings open with nothing but this Wabi server. The app the server itself
// serves (a real build), a disposable server and made-up accounts, behind the strictest content rules
// Wabi ships: Caddyfile.example, and as in the desktop app no `fetch` of a blob: address. Every other
// host is refused and written down. Desktop and phone width.
//
//   STATIC_BUILD=1 npm run build && node scripts/model-engine-browser-smoke.mjs [desktop|phone]
// The second half, broken and large files and closing early, is model-engine-trouble-browser-smoke.mjs.
// WABI_SMOKE_SERVER_BINARY, WABI_SMOKE_CHROMIUM_PATH; WABI_SMOKE_SCREENSHOTS names a folder for pictures.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync, crc32 } from 'node:zlib';
import JSZip from 'jszip';
import { chromium } from 'playwright';
import { io } from 'socket.io-client';
import { emptyServer } from './disposable-server.mjs';
import { openWorkspace, waitForAppShell, WORKSPACES } from './smoke-shell.mjs';
import { waitForState } from './office-state-wait.mjs';

const at = (path) => fileURLToPath(new URL(path, import.meta.url));
const pictures = process.env.WABI_SMOKE_SCREENSHOTS;
const [onlyWidth, part = 'types'] = process.argv.slice(2);
const began = Date.now();
const done = (name) => console.log(`ok   ${name} (${Math.round((Date.now() - began) / 1000)} s)`);
const ELSEWHERE = 'https://elsewhere.example';

// --- models -------------------------------------------------------------------------------------
function png([r, g, b]) {
	const chunk = (type, data) => { const body = Buffer.concat([Buffer.from(type), data]), out = Buffer.alloc(body.length + 8); out.writeUInt32BE(data.length); body.copy(out, 4); out.writeUInt32BE(crc32(body), body.length + 4); return out; };
	const head = Buffer.alloc(13); head.writeUInt32BE(8, 0); head.writeUInt32BE(8, 4); head[8] = 8; head[9] = 2;
	const rows = Buffer.concat(Array.from({ length: 8 }, () => Buffer.from([0, ...Array(8).fill([r, g, b]).flat()])));
	return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', head), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}
/** A box of 24 corners, so that every side has its own normal and picture. */
function box() {
	const position = [], normal = [], uv = [], index = [];
	for (const axis of [0, 1, 2]) for (const side of [-1, 1]) {
		const [u, v] = [(axis + 1) % 3, (axis + 2) % 3], first = position.length / 3;
		for (const [a, b] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
			const p = [0, 0, 0], n = [0, 0, 0]; p[axis] = side; p[u] = a; p[v] = b; n[axis] = side;
			position.push(...p); normal.push(...n); uv.push((a + 1) / 2, (b + 1) / 2);
		}
		index.push(...(side > 0 ? [0, 1, 2, 0, 2, 3] : [0, 2, 1, 0, 3, 2]).map((i) => first + i));
	}
	return { position, normal, uv, index };
}
const BOX = box();
/** `where` gives the addresses of the shapes and of the picture; without it both are inside a .glb. */
function gltf(where) {
	const bin = Buffer.concat([Buffer.from(new Float32Array([...BOX.position, ...BOX.normal, ...BOX.uv]).buffer), Buffer.from(new Uint16Array(BOX.index).buffer)]);
	const image = png([230, 20, 20]), all = Buffer.concat([bin, image, Buffer.alloc((4 - (bin.length + image.length) % 4) % 4)]);
	const views = [[0, 288], [288, 288], [576, 192], [768, 72]].map(([byteOffset, byteLength]) => ({ buffer: 0, byteOffset, byteLength }));
	const json = {
		asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0, name: 'Box' }],
		meshes: [{ primitives: [{ attributes: { POSITION: 0, NORMAL: 1, TEXCOORD_0: 2 }, indices: 3, material: 0 }] }],
		materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 }, metallicFactor: 0 } }], textures: [{ source: 0 }],
		accessors: [{ bufferView: 0, componentType: 5126, count: 24, type: 'VEC3', min: [-1, -1, -1], max: [1, 1, 1] }, { bufferView: 1, componentType: 5126, count: 24, type: 'VEC3' }, { bufferView: 2, componentType: 5126, count: 24, type: 'VEC2' }, { bufferView: 3, componentType: 5123, count: 36, type: 'SCALAR' }]
	};
	if (where) return Buffer.from(JSON.stringify({ ...json, bufferViews: views, images: [{ uri: where.image ?? `data:image/png;base64,${image.toString('base64')}` }], buffers: [{ byteLength: bin.length, uri: where.bin ?? `data:application/octet-stream;base64,${bin.toString('base64')}` }] }));
	let text = JSON.stringify({ ...json, bufferViews: [...views, { buffer: 0, byteOffset: bin.length, byteLength: image.length }], images: [{ bufferView: 4, mimeType: 'image/png' }], buffers: [{ byteLength: all.length }] });
	text = text.padEnd(Math.ceil(text.length / 4) * 4);
	const words = (...values) => Buffer.from(new Uint32Array(values).buffer);
	return Buffer.concat([words(0x46546c67, 2, 28 + text.length + all.length, text.length, 0x4e4f534a), Buffer.from(text), words(all.length, 0x004e4942), all]);
}
/** The same box, going up and down once a second, for 20 seconds: a clip that began again would hide how far it has come. */
function moving() {
	const times = Array.from({ length: 41 }, (_, i) => i / 2), places = times.flatMap((_, i) => [0, i % 2 * 0.4, 0]);
	const json = JSON.parse(gltf({}).toString()), bin = Buffer.from(new Float32Array([...times, ...places]).buffer);
	json.buffers.push({ byteLength: bin.length, uri: `data:application/octet-stream;base64,${bin.toString('base64')}` });
	json.bufferViews.push({ buffer: 1, byteOffset: 0, byteLength: 164 }, { buffer: 1, byteOffset: 164, byteLength: 492 });
	json.accessors.push({ bufferView: 4, componentType: 5126, count: 41, type: 'SCALAR', min: [0], max: [20] }, { bufferView: 5, componentType: 5126, count: 41, type: 'VEC3' });
	json.animations = [{ name: 'Up and down', channels: [{ sampler: 0, target: { node: 0, path: 'translation' } }], samplers: [{ input: 4, output: 5, interpolation: 'LINEAR' }] }];
	return Buffer.from(JSON.stringify(json));
}
/** `copies` boxes in a grid, 12 triangles of 50 bytes each. */
function stl(copies) {
	const out = Buffer.alloc(84 + copies * 600), wide = Math.ceil(Math.sqrt(copies));
	out.writeUInt32LE(copies * 12, 80);
	for (let copy = 0, offset = 84; copy < copies; copy += 1) for (let i = 0; i < 36; i += 3, offset += 50) for (let axis = 0; axis < 3; axis += 1) {
		out.writeFloatLE(BOX.normal[BOX.index[i] * 3 + axis], offset + axis * 4);
		for (let corner = 0; corner < 3; corner += 1) out.writeFloatLE(BOX.position[BOX.index[i + corner] * 3 + axis] + (axis === 0 ? (copy % wide) * 3 : axis === 1 ? Math.floor(copy / wide) * 3 : 0), offset + 12 + corner * 12 + axis * 4);
	}
	return out;
}
const triples = (list, line) => Array.from({ length: list.length / 3 }, (_, i) => line(...list.slice(i * 3, i * 3 + 3))).join('\n');
const obj = () => Buffer.from(`o Box\n${triples(BOX.position, (x, y, z) => `v ${x} ${y} ${z}`)}\n${triples(BOX.index, (a, b, c) => `f ${a + 1} ${b + 1} ${c + 1}`)}\n`);
/** `image` puts a picture on every side. */
async function threeMf(image) {
	const zip = new JSZip();
	zip.file('[Content_Types].xml', '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/></Types>');
	zip.file('_rels/.rels', '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Target="/3D/3dmodel.model" Id="r0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>');
	if (image) {
		zip.file('3D/_rels/3dmodel.model.rels', '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Target="/3D/Textures/a.png" Id="r1" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dtexture"/></Relationships>');
		zip.file('3D/Textures/a.png', image);
	}
	const paint = image ? '<m:texture2d id="2" path="/3D/Textures/a.png" contenttype="image/png"/><m:texture2dgroup id="3" texid="2"><m:tex2coord u="0" v="0"/><m:tex2coord u="1" v="0"/><m:tex2coord u="1" v="1"/></m:texture2dgroup>' : '';
	zip.file('3D/3dmodel.model', `<?xml version="1.0"?><model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" xmlns:m="http://schemas.microsoft.com/3dmanufacturing/material/2015/02"><resources>${paint}<object id="1" type="model"><mesh><vertices>${triples(BOX.position, (x, y, z) => `<vertex x="${x}" y="${y}" z="${z}"/>`)}</vertices><triangles>${triples(BOX.index, (a, b, c) => `<triangle v1="${a}" v2="${b}" v3="${c}"${image ? ' pid="3" p1="0" p2="1" p3="2"' : ''}/>`)}</triangles></mesh></object></resources><build><item objectid="1"/></build></model>`);
	return await zip.generateAsync({ type: 'nodebuffer' });
}
const drawing = (name) => readFileSync(at(`../node_modules/@sunbox/occt-import-js/test/testfiles/${name}`));

// --- a server, and in front of it what a reverse proxy adds --------------------------------------
const shipped = /^\s*Content-Security-Policy "([^"]*)"/m.exec(readFileSync(at('../../Caddyfile.example'), 'utf8'))[1];
const rules = shipped.split(';').map((rule) => rule.trim()).filter((rule) => rule !== 'upgrade-insecure-requests')
	.map((rule) => (rule.startsWith('connect-src') ? `${rule.replace(/ blob:/, '')} ws:` : rule)).join('; ');
assert.ok(!/unsafe-eval'(?<!wasm-unsafe-eval')/.test(rules) && !/connect-src[^;]*blob:/.test(rules), rules);
const server = await emptyServer();
const target = new URL(server.origin);
const front = http.createServer((request, response) => {
	const onward = http.request({ host: target.hostname, port: target.port, path: request.url, method: request.method, headers: request.headers }, (answer) => {
		response.writeHead(answer.statusCode, { ...answer.headers, 'content-security-policy': rules });
		answer.pipe(response);
	});
	onward.on('error', () => response.destroy());
	response.on('close', () => onward.destroy());
	request.pipe(onward);
});
front.on('upgrade', (request, socket, head) => {
	const onward = net.connect(Number(target.port), target.hostname, () => {
		onward.write(`${request.method} ${request.url} HTTP/1.1\r\n${Object.entries(request.headers).map(([name, value]) => `${name}: ${value}`).join('\r\n')}\r\n\r\n`);
		onward.write(head); socket.pipe(onward).pipe(socket);
	});
	for (const end of [onward, socket]) end.on('error', () => { onward.destroy(); socket.destroy(); });
});
await new Promise((resolve) => front.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${front.address().port}`;

async function api(path, { token, method = 'POST', body, headers = {}, tries = 40 } = {}) {
	const raw = body instanceof Uint8Array;
	const response = await fetch(`${server.origin}/api${path}`, { method, body: raw ? body : JSON.stringify(body), headers: { ...(raw ? {} : { 'Content-Type': 'application/json' }), ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers } }).catch((error) => {
		// Told to wait before the whole part was sent, the server closes the connection.
		if (raw && tries) return { status: 429, json: async () => null };
		throw error;
	});
	const answer = await response.json().catch(() => null);
	if (response.status === 429 && tries) { await new Promise((resolve) => setTimeout(resolve, 250)); return await api(path, { token, method, body, headers, tries: tries - 1 }); }
	assert.ok(response.ok, `${path}: ${response.status} ${JSON.stringify(answer)}`);
	return answer;
}
let browser;
try {
	const account = await api('/auth/register', { body: { username: 'model_fixture', password: 'Local-fixture-only-3200!' } });
	const token = account.accessToken;
	const room = (await api('/channels', { token, body: { name: 'models-fixture', channel_type: 'text' } })).id;
	const live = io(server.origin, { auth: { token }, transports: ['websocket'] });
	await new Promise((resolve, reject) => { live.once('connect', resolve); live.once('connect_error', reject); });
	live.emit('join', 'model_fixture');
	live.emit('join-channel', room);
	live.on('message-error', (answer) => console.log('message refused', JSON.stringify(answer)));
	/** Puts the file into the room, as a message. */
	async function send(fileName, bytes) {
		const begun = await api('/upload/resumable/init', { token, body: { fileName, fileSize: bytes.length, mimeType: 'application/octet-stream', channelId: room } });
		for (let offset = 0; offset < bytes.length; offset += 4 << 20)
			await api(`/upload/resumable/chunk?uploadId=${begun.uploadId}&offset=${offset}`, { token, method: 'PUT', headers: { 'x-upload-token': begun.uploadToken }, body: bytes.subarray(offset, offset + (4 << 20)) });
		const { fileUrl } = await api('/upload/resumable/complete', { token, body: { uploadId: begun.uploadId, uploadToken: begun.uploadToken } });
		const clientMessageId = randomUUID();
		await new Promise((resolve, reject) => {
			const late = setTimeout(() => reject(new Error(`${fileName} did not come back as a message`)), 10_000);
			const heard = (event, message) => { if (JSON.stringify(message ?? null).includes(clientMessageId)) { clearTimeout(late); live.offAny(heard); resolve(); } };
			live.onAny(heard);
			live.emit('message', { channelId: room, text: `Shared: ${fileName}`, type: 'file', fileUrl, fileName, fileSize: bytes.length, clientMessageId });
		});
	}
	// Name, bytes, and what the inspector must say about it.
	const GOOD = [
		['box.glb', gltf(), 1, 12, 'red'], ['box.gltf', gltf({}), 1, 12, 'red'], ['box.obj', obj(), 1, 12], ['box.stl', stl(1), 1, 12], ['box.3mf', await threeMf(), 1, 12], ['painted.3mf', await threeMf(png([230, 20, 20])), 1, 12, 'red'], ['badpaint.3mf', await threeMf(Buffer.from('no picture')), 1, 12],
		['cube.step', drawing('cube-10x10mm/Cube 10x10.stp'), 1, 12, 'black'], ['cube.stp', drawing('rounded-cube/rounded-cube.step'), 1, 84],
		['cube.igs', drawing('cube-10x10mm/Cube 10x10.igs'), 1, 12, 'black'], ['assembly.stp', drawing('cax-if/as1_pe_203.stp'), 18, 3848]
	];
	const noise = Buffer.from('this is not a model of any kind '.repeat(40));
	const BROKEN = ['glb', 'gltf', 'stl', '3mf', 'step', 'igs'].map((type) => [`broken.${type}`, noise]);
	for (const [name, bytes] of [...GOOD, ...BROKEN, ['spy.gltf', gltf({ image: `${ELSEWHERE}/seen.png` })], ['spyshape.gltf', gltf({ bin: `${ELSEWHERE}/shape.bin` })], ['large.stl', stl(40_000)], ['toolarge.step', Buffer.alloc(61 * 1024 * 1024, 32)]]) await send(name, bytes);
	live.close();
	if (process.env.WABI_SMOKE_WAIT) done('the files are in the room');

	browser = await chromium.launch({ headless: false, executablePath: process.env.WABI_SMOKE_CHROMIUM_PATH || undefined, args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
	const widths = [['desktop', { viewport: { width: 1440, height: 900 } }], ['phone', { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true }]];
	for (const [width, view] of widths.filter(([name]) => !onlyWidth || name === onlyWidth)) {
		const context = await browser.newContext({ ...view, serviceWorkers: 'block' });
		const page = await context.newPage();
		page.setDefaultTimeout(Number(process.env.WABI_SMOKE_WAIT) || 30_000);
		const elsewhere = [], refused = [], errors = [], fetched = [];
		await context.route((url) => url.origin !== origin && /^https?:$/.test(url.protocol), (route) => { elsewhere.push(route.request().url()); return route.abort(); });
		page.on('request', (request) => fetched.push(new URL(request.url()).pathname));
		page.on('pageerror', (error) => errors.push(error.message));
		page.on('console', (message) => { if (/Content.Security.Policy|Refused to/i.test(message.text())) refused.push(message.text()); });
		await page.addInitScript(({ origin, account }) => {
			const scope = encodeURIComponent(origin);
			sessionStorage.setItem(`wabi_auth_token:${scope}`, account.accessToken);
			localStorage.setItem(`wabi_username:${scope}`, account.user.username);
			localStorage.setItem(`wabi_db_user_id:${scope}`, String(account.user.id));
			localStorage.setItem('notificationsEnabled', 'false');
			// How often a model was drawn.
			window.__drawn = 0;
			for (const name of ['drawElements', 'drawArrays']) {
				const own = WebGL2RenderingContext.prototype[name];
				WebGL2RenderingContext.prototype[name] = function (...given) {
					if (this.canvas.closest?.('.models')) window.__drawn++;
					return own.apply(this, given);
				};
			}
			/** The points of a picture, each as four numbers. */
			window.__points = async (image) => {
				const picture = new Image(); picture.src = `data:image/png;base64,${image}`; await picture.decode();
				const canvas = document.createElement('canvas'); canvas.width = picture.width; canvas.height = picture.height;
				const draw = canvas.getContext('2d'); draw.drawImage(picture, 0, 0);
				return draw.getImageData(0, 0, picture.width, picture.height);
			};
		}, { origin, account });
		await page.goto(origin);
		await waitForAppShell(page);
		// The rules really hold in this page: a stand-in for `Function` would otherwise prove nothing.
		await page.evaluate(() => setTimeout(() => { try { new Function('return 1')(); window.__text = 'runs'; } catch { window.__text = 'refused'; } }));
		await waitForState(page, () => window.__text === 'refused');
		const engine = () => fetched.filter((path) => /occt-import-js|occtCad\.worker|model-loader\.worker/.test(path));
		assert.deepEqual(engine(), [], 'nothing of the 3D engine is loaded before a model is opened');
		refused.length = 0; elsewhere.length = 0; // what the start page asks for is not this check's matter

		const models = page.locator('.models').filter({ visible: true }).last();
		const openSurface = async () => {
			if (await models.isVisible()) return;
			await openWorkspace(page, { ...WORKSPACES.model, channel: 'models-fixture' });
			await models.waitFor();
		};
		const close = async () => { const x = models.getByRole('button', { name: 'Close viewer', exact: true }); if (await x.isVisible()) await x.click(); };
		/** From its message the first time, then from the list of recent models. */
		const openFile = async (name) => {
			if (await models.isVisible()) {
				await close();
				const recent = models.locator('li button', { hasText: name });
				if (await recent.isVisible()) return await recent.click();
			}
			// Closed while 23 MB of triangles load, the page is busy for seconds on a slow machine.
			await openWorkspace(page, { ...WORKSPACES.chat, channel: 'models-fixture', patience: 30_000 });
			await page.locator('.model-bar', { has: page.getByTitle(name, { exact: true }) }).getByRole('button', { name: /^Open (?:model|CAD) workspace$/ }).click();
			await models.waitFor();
		};
		const shot = (name) => pictures && page.screenshot({ path: join(pictures, `${width}-${name}.png`) });
		/** The colour in the middle of the drawing, and of its upper left corner. */
		const colours = async () => {
			const image = (await models.locator('canvas').screenshot()).toString('base64');
			return await page.evaluate(async (image) => {
				const { data, width, height } = await window.__points(image);
				const at = (x, y) => [...data.subarray((y * width + x) * 4, (y * width + x) * 4 + 3)];
				return { middle: at(width >> 1, height >> 1), corner: at(4, 4) };
			}, image);
		};
		const shows = async (meshes, triangles, colour, label) => {
			const inspect = models.getByRole('button', { name: 'Inspect', exact: true });
			const failure = models.locator('.w-notice').first();
			await inspect.and(page.locator(':enabled')).or(failure).first().waitFor({ timeout: 2 * (Number(process.env.WABI_SMOKE_WAIT) || 30_000) });
			if (await failure.isVisible()) assert.fail(`${label}: ${await failure.textContent()}`);
			const seen = await colours();
			if (colour === 'black') assert.ok(seen.middle.every((value) => value < 6) && seen.corner.some((value) => value > 8), `${label}: black, as the file says ${JSON.stringify(seen)}`);
			else assert.ok(seen.middle.some((value, i) => Math.abs(value - seen.corner[i]) > 24), `${label}: something is drawn ${JSON.stringify(seen)}`);
			if (colour === 'red') assert.ok(seen.middle[0] > 90 && seen.middle[0] > seen.middle[1] * 2, `${label}: its picture is on it ${JSON.stringify(seen)}`);
			await inspect.click();
			const summary = (await models.locator('.mv-panel-summary').textContent()).replace(/,/g, '');
			assert.ok(new RegExp(`\\b${meshes}\\b.*\\b${triangles}\\b`).test(summary), `${label}: ${summary}`);
			await inspect.click();
			// The panel changes the size of the drawing. The model must be there afterwards as well.
			let after;
			for (const end = Date.now() + 5000; Date.now() < end;) {
				after = await colours();
				if (after.middle.some((value, i) => Math.abs(value - seen.middle[i]) < 24) && after.middle.join() !== after.corner.join()) return;
				await page.waitForTimeout(100);
			}
			assert.fail(`${label}: gone after the panel was open ${JSON.stringify({ seen, after })}`);
		};
		const quiet = (label) => { assert.deepEqual({ elsewhere, refused, errors }, { elsewhere: [], refused: [], errors: [] }, label); };
		const drawn = () => page.evaluate(() => window.__drawn);
		/** Nothing is drawn for half a second and ten frames, once the view has come to a stop. Both, because a busy machine can take longer than that for one frame. */
		const rests = async (label) => assert.ok(await page.evaluate(() => new Promise((tell) => {
			const end = performance.now() + 30_000;
			let last = window.__drawn, since = performance.now(), frames = 0;
			const look = () => {
				if (window.__drawn !== last) [last, since, frames] = [window.__drawn, performance.now(), 0];
				else if (++frames >= 10 && performance.now() - since >= 500) return tell(true);
				if (performance.now() < end) requestAnimationFrame(look);
				else tell(false);
			};
			requestAnimationFrame(look);
		})), `${label}: drawn over and over although nothing moves`);
		/** The model itself, without the buttons that lie on it. */
		const look = async () => {
			const buttons = (visibility) => page.evaluate((visibility) => { for (const node of document.querySelectorAll('.models .mv-stage > :not(canvas)')) node.style.visibility = visibility; }, visibility);
			await buttons('hidden');
			const seen = await models.locator('canvas').screenshot({ animations: 'disabled' });
			await buttons('');
			return seen;
		};
		/** Nobody can tell them apart. Drawn once more, a point can be one step of 255 lighter or darker. */
		const alike = (one, other) => page.evaluate(async (both) => {
			const [a, b] = await Promise.all(both.map(async (image) => (await window.__points(image)).data));
			return a.length === b.length && a.every((value, i) => Math.abs(value - b[i]) < 4);
		}, [one, other].map((picture) => picture.toString('base64')));
		/** Both have to be the same picture. When they are not, both lie in the folder for pictures. */
		const same = async (one, other, words) => {
			if (await alike(one, other)) return;
			if (pictures) for (const [at, picture] of [one, other].entries()) writeFileSync(join(pictures, `${width}-not-the-same-${at + 1}.png`), picture);
			assert.fail(words);
		};
		const goesOn = async (label) => {
			for (let i = 0, seen = await look(); i < 3; i++) {
				const end = Date.now() + 10_000;
				let next = await look();
				while (await alike(seen, next) && Date.now() < end) next = await look();
				assert.ok(!await alike(seen, next), `${label}: it stands still`);
				seen = next;
			}
		};
		/** The change is seen, and then the viewer rests again. */
		const shown = async (label, change) => {
			await rests(`before ${label}`);
			const [old, before] = [await look(), await drawn()];
			await change();
			await rests(label);
			assert.ok(await drawn() > before, `${label}: not drawn`);
			assert.ok(!await alike(old, await look()), `${label}: the picture is the one from before`);
		};
		/** Pulls the model by so much, and lets go while the mouse still moves. */
		const pull = async (right, down) => {
			const { x, y, width, height } = await models.locator('canvas').boundingBox();
			await page.mouse.move(x + width / 2, y + height / 2); await page.mouse.down();
			await page.mouse.move(x + width / 2 + right, y + height / 2 + down, { steps: 6 }); await page.mouse.up();
		};

		if (part !== 'trouble') {
		for (const [name, , meshes, triangles, colour] of GOOD) {
			await openFile(name);
			await shows(meshes, triangles, colour, name);
			await shot(name); if (process.env.WABI_SMOKE_WAIT) done(name);
			quiet(name);
		}
		done(`${width}: ${GOOD.map(([name]) => name).join(', ')}`);

		// From a drawing to a mesh and back, without closing the viewer in between.
		for (const [name, colour] of [['box.glb', 'red'], ['cube.step', 'black'], ['box.glb', 'red']]) {
			await models.getByRole('button', { name: 'Recent models' }).click();
			await page.getByRole('menuitem', { name }).click();
			await models.locator('.bar', { hasText: name }).waitFor();
			await shows(1, 12, colour, `${name}, from another model`);
		}
		done(`${width}: one model after another without closing`);

		await openSurface(); await close();
		await models.locator('input[type=file]').setInputFiles({ name: 'mine.glb', mimeType: 'model/gltf-binary', buffer: gltf() });
		await shows(1, 12, 'red', 'a model from this device');
		await close();
		if (!await models.locator('form.link').isVisible()) await models.getByRole('button', { name: 'Model link / example' }).click();
		await models.getByRole('button', { name: 'Try sample' }).click();
		await shows(2, '\\d+', undefined, 'the sample');
		await shot('sample');
		quiet('a model from this device and the sample');
		done(`${width}: a model from this device, the sample`);

		// A model nobody touches is not drawn: that would empty a phone, and a large one holds up the page.
		await close();
		await models.locator('input[type=file]').setInputFiles({ name: 'moving.gltf', mimeType: 'model/gltf+json', buffer: moving() });
		await shows(1, 12, 'red', 'a model with a clip');
		const press = (name) => models.getByRole('button', { name, exact: true }).click();
		const turn = (name) => models.getByRole('switch', { name, exact: true }).click();
		const slider = models.locator('.mv-transport input[type=range]');
		await goesOn('a clip that plays');
		await press('Pause animation');
		await rests('a clip that is stopped');
		await slider.fill('0');
		await shown('another time of the clip', () => slider.fill('0.5'));
		await page.waitForTimeout(1300);
		const [further, since] = await models.locator('.mv-transport').evaluate((bar) => new Promise((tell) => {
			const slider = bar.querySelector('input[type=range]'), old = slider.valueAsNumber, pressed = performance.now();
			bar.querySelector('button').click();
			const look = () => slider.valueAsNumber === old ? requestAnimationFrame(look) : tell([slider.valueAsNumber - old, (performance.now() - pressed) / 1000]);
			look();
		}));
		// The time it rested is no part of the clip. However slow the machine is, it can't be further than the time since the press.
		assert.ok(further > 0 && further < since + 0.1, `a clip that rested goes on where it stood: it is ${further} s further, ${since} s after the press`);
		await goesOn('a clip that is played again');
		await press('Pause animation');
		await slider.fill('0');
		for (const [name, label] of [['Top', 'from above'], ['Front', 'from the front'], ['Wireframe', 'lines only'], ['Shaded', 'shaded again']]) await shown(label, () => press(name));
		await shown('a turn of the wheel', async () => { await models.locator('canvas').hover(); await page.mouse.wheel(0, 400); });
		await shown('a pull with the mouse', () => pull(70, 20));
		const inTime = await models.locator('.mv-stage').evaluate((stage) => new Promise((tell) => requestAnimationFrame(() => {
			const before = window.__drawn;
			stage.style.width = '80%';
			// Asked for before the viewer hears of its new size, so this is the first thing in the next frame.
			requestAnimationFrame(() => { tell(window.__drawn > before); stage.style.width = ''; });
		})));
		assert.ok(inTime, 'a new size is drawn before anybody sees it empty');

		// The view glides on after a pull, and it does so to the end: what is left of it would come with the next press.
		const glidesOut = async (label, right, down) => {
			await pull(right, down);
			await rests(label);
			const end = await look(), { x, y, height } = await models.locator('canvas').boundingBox();
			await page.mouse.move(x + 6, y + height / 2); await page.mouse.down(); await page.waitForTimeout(400); await page.mouse.up();
			await rests(`${label}, then a press beside the model`);
			await same(end, await look(), `${label}: the rest of it came with the next press`);
		};
		await glidesOut('a pull', -60, 30);
		await press('Top'); // from there the view only turns, it doesn't move
		await glidesOut('a pull from above', 120, 0);
		// Over the top nothing moves any more. What is left of such a pull must not hold back the next one.
		const fromTop = async (...pulls) => {
			await press('Top');
			for (const down of pulls) { await rests('from above'); await pull(0, down); }
			await rests('a pull from above');
			return look();
		};
		await same(await fromTop(-60), await fromTop(300, -60), 'a pull over the top: the rest of it came with the next one');
		await press('Display');
		const reset = async () => { await press('Reset camera'); await rests('Reset camera'); return await look(); };
		const home = await reset();
		await pull(-120, 0);
		await same(home, await reset(), 'Reset camera goes back to the same place in the middle of a glide');

		await shown('without the grid', () => turn('Ground grid'));
		await shown('with the grid', () => turn('Ground grid'));
		await shown('other colours', () => page.evaluate(() => { for (const role of ['--w-line-strong', '--w-line']) document.documentElement.style.setProperty(role, 'red'); }));
		await turn('Auto-rotate');
		await goesOn('a model that turns by itself');
		await turn('Auto-rotate');
		await rests('a model that no longer turns');
		quiet('a model nobody touches');
		done(`${width}: a model nobody touches is not drawn again, every change is`);

		await openFile('spy.gltf');
		await shows(1, 12, undefined, 'spy.gltf');
		await models.getByText('Viewer information').click();
		await models.getByText('keeps a part of itself in another place').waitFor();
		await openFile('spyshape.gltf');
		await models.getByText('keeps a part of itself in another place').waitFor();
		quiet('a model that names another site');
		done(`${width}: a model that names another site calls nobody and says so`);

		}
		if (part !== 'types') {
		for (const [name] of BROKEN) {
			await openFile(name);
			await models.locator('.w-notice').first().waitFor();
			if (process.env.WABI_SMOKE_WAIT) done(name);
			assert.ok((await models.locator('.w-notice').first().textContent()).trim().length > 20, name);
			assert.equal(page.workers().length, 0, `${name}: no worker is left`);
		}
		await shot('broken');
		errors.length = 0;
		await openFile('toolarge.step');
		await models.getByText('60 MB').waitFor();
		await openFile('large.stl');
		await shows(1, 480000, undefined, 'large.stl');
		quiet('broken and large files');
		done(`${width}: broken files say so; 23 MB of triangles open; a STEP file above 60 MB is refused`);

		// Closed at different moments of loading: nothing goes on, and the next model opens.
		for (const wait of [0, 40, 150, 400]) for (const name of ['assembly.stp', 'large.stl', 'box.3mf']) {
			await openFile(name);
			await page.waitForTimeout(wait);
			await close();
			await models.getByText('No model selected yet').waitFor();
		}
		for (const end = Date.now() + 5000; page.workers().length && Date.now() < end;) await page.waitForTimeout(50);
		assert.equal(page.workers().length, 0, 'no worker goes on after the viewer is closed');
		await openFile('box.glb');
		await shows(1, 12, 'red', 'after closing');
		quiet('closing while it loads');
		assert.ok(engine().length > 0);
		done(`${width}: closing while it loads`);
		}
		await context.close();
	}
} catch (error) {
	if (pictures) for (const page of browser?.contexts().flatMap((context) => context.pages()) ?? []) await page.screenshot({ path: join(pictures, 'failure.png') }).catch(() => {});
	throw error;
} finally {
	await browser?.close();
	front.closeAllConnections(); front.close();
	await server.stop();
}
