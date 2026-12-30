// One bar of phone signal in front of a server, for a browser script. The program itself is `one-bar`, next to this file.
//
//   import { oneBar } from '../../scripts/one-bar/one-bar.mjs';
//   const line = await oneBar(server.origin);
//   const browser = await chromium.launch(line.browser);   // it has to know the line's name
//   await page.goto(line.address);                   // this person has one bar
//   await friend.goto(server.origin);                // this one has good signal
//   await line.drop(15);                             // the signal is gone now, for 15 s
//   const { up, down } = await line.meter(true);     // bytes since the last time (down.line, up.line), then start at zero
//   line.stop();
//
// Use the page the server itself hands out, not Vite's: Vite sends thousands of loose files. To try your own changes, build them
// (STATIC_BUILD=1 bun run build) and put ownPage() between:  oneBar(await ownPage(server.origin, 'build'))
// The address has a name (wabi.test) because Wabi keeps no offline copy on 127.0.0.1. Only the full Chromium takes that name for a
// secure address, not Playwright's small one: hence `channel` in line.browser.
// Without https a browser takes gzip and no Brotli, so the page's files are larger here than on a server with https. For times as
// people have them, put a real web server at the end (--front).
// No hole comes by itself here. More words go to the program: oneBar(origin, '--hole', '15/120'), oneBar(origin, '--line', 'far').
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { brotliCompress, constants, gzip } from 'node:zlib';

export async function oneBar(origin, ...options) {
	const holes = options.includes('--hole') ? [] : ['--steady'];
	const child = spawn('python3', [fileURLToPath(new URL('one-bar', import.meta.url)), origin, '--json', ...holes, ...options], { stdio: ['ignore', 'pipe', 'inherit'] });
	const kill = () => child.kill();
	process.once('exit', kill);
	const { address: door, desk } = await new Promise((resolve, reject) => {
		let text = '';
		child.stdout.on('data', (data) => { text += data; if (text.includes('\n')) resolve(JSON.parse(text.split('\n')[0])); });
		child.once('exit', (code) => reject(new Error(`one-bar did not start (${code})`)));
		child.once('error', reject);
	});
	child.stdout.removeAllListeners('data');
	child.stdout.on('data', (data) => process.stderr.write(data));
	const address = `http://wabi.test:${new URL(door).port}`;
	const ask = async (path) => (await fetch(`${desk}/${path}`)).json();
	return {
		address, door, desk,
		browser: { channel: 'chromium', args: ['--no-proxy-server', '--host-resolver-rules=MAP wabi.test 127.0.0.1', `--unsafely-treat-insecure-origin-as-secure=${address}`] },
		drop: (seconds = 15) => ask(`drop?seconds=${seconds}`),
		meter: (reset = false) => ask(`meter?reset=${reset ? 1 : 0}`),
		stop: () => { process.removeListener('exit', kill); kill(); }
	};
}

const TYPES = { '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp', '.wasm': 'application/wasm', '.woff2': 'font/woff2' };

/** Your own build in front of a server: its files come from `folder`, everything else from the server. Returns its address. */
export async function ownPage(origin, folder) {
	const target = new URL(origin), small = promisify(brotliCompress), zipped = promisify(gzip);
	const file = async (path, headers) => {
		if (path.startsWith('/api') || path.startsWith('/socket.io') || path.startsWith('/uploads') || path.includes('..')) return null;
		const built = path.startsWith('/_app/immutable/');
		let place = join(folder, normalize(path === '/' ? '/index.html' : path));
		let body = await readFile(place).catch(() => null);
		if (!body && !built && !extname(path)) body = await readFile(place = join(folder, 'index.html')).catch(() => null);
		if (!body) return null;
		const type = TYPES[extname(place)] ?? 'application/octet-stream', fresh = /\/(index\.html|sw\.js|manifest\.webmanifest)$/.test(place);
		const answer = { 'content-type': type, 'cache-control': fresh ? 'no-cache' : 'public, max-age=31536000, immutable', vary: 'accept-encoding' };
		const takes = headers['accept-encoding'] ?? '', packs = !/^(image\/(png|webp)|font)/.test(type);
		if (packs && /\bbr\b/.test(takes)) {
			body = await readFile(`${place}.br`).catch(() => small(body, { params: { [constants.BROTLI_PARAM_QUALITY]: 5 } }));
			answer['content-encoding'] = 'br';
		} else if (packs && /\bgzip\b/.test(takes)) {
			body = await zipped(body);
			answer['content-encoding'] = 'gzip';
		}
		return { body, answer };
	};
	const pass = (request, extra = {}) => http.request({ host: target.hostname, port: target.port, method: request.method, path: request.url, headers: request.headers, ...extra });
	const server = http.createServer(async (request, response) => {
		const found = request.method === 'GET' && await file(decodeURIComponent(new URL(request.url, origin).pathname), request.headers);
		if (found) return void response.writeHead(200, { ...found.answer, 'content-length': found.body.length }).end(found.body);
		const on = pass(request).on('response', (answer) => { response.writeHead(answer.statusCode, answer.rawHeaders); answer.pipe(response); });
		on.on('error', () => response.destroy());
		response.on('close', () => on.destroy());
		request.pipe(on);
	});
	server.on('upgrade', (request, socket, head) => {
		const on = pass(request).on('upgrade', (answer, other, first) => {
			const lines = [`HTTP/1.1 101 ${answer.statusMessage}`];
			for (let i = 0; i < answer.rawHeaders.length; i += 2) lines.push(`${answer.rawHeaders[i]}: ${answer.rawHeaders[i + 1]}`);
			socket.write(`${lines.join('\r\n')}\r\n\r\n`);
			if (first.length) socket.write(first);
			if (head.length) other.write(head);
			for (const one of [socket, other]) { one.setNoDelay(true); one.setTimeout(0); one.on('error', () => { socket.destroy(); other.destroy(); }); one.on('close', () => { socket.destroy(); other.destroy(); }); }
			other.pipe(socket).pipe(other);
		});
		on.on('response', () => socket.destroy()).on('error', () => socket.destroy()).end();
	});
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
	server.unref();
	return `http://127.0.0.1:${server.address().port}`;
}
