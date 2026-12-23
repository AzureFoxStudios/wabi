// A slowed line and a reverse proxy, both on this machine, for measure.mjs.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import http2 from 'node:http2';
import net from 'node:net';
import { join } from 'node:path';

const listen = server => new Promise(done => server.listen(0, '127.0.0.1', () => done(server.address().port)));

/**
 * A line that every connection shares: so many bytes a second each way, and half the round trip on
 * each way. The browser's own slowing (CDP) leaves out what a service worker fetches; this does not.
 */
export async function slowLine(target, { down, up, roundTrip }) {
	const direction = rate => {
		let free = 0; // when the line has sent everything handed to it so far
		return bytes => { const now = performance.now(); free = Math.max(now, free) + bytes / rate * 1000; return free - now; };
	};
	const toBrowser = direction(down), toServer = direction(up), open = new Set();
	const pipe = (from, to, takes) => {
		let waiting = 0, last = Promise.resolve();
		const later = (ms, act) => { const due = performance.now() + ms; last = last.then(async () => { const left = due - performance.now(); if (left > 0.5) await new Promise(done => setTimeout(done, left)); act(); }); };
		from.on('data', data => {
			for (let at = 0; at < data.length; at += 1460) {
				const piece = data.subarray(at, at + 1460); waiting += piece.length;
				later(takes(piece.length) + roundTrip / 2, () => { waiting -= piece.length; if (!to.destroyed) to.write(piece); if (waiting < 128_000 && from.isPaused()) from.resume(); });
			}
			if (waiting > 256_000) from.pause();
		});
		from.on('end', () => later(roundTrip / 2, () => to.end()));
		from.on('error', () => to.destroy()); from.on('close', () => later(roundTrip / 2, () => { if (!to.destroyed) to.end(); }));
	};
	const server = net.createServer(browser => {
		const far = net.connect(target, '127.0.0.1');
		for (const socket of [browser, far]) { socket.setNoDelay(true); open.add(socket); socket.on('close', () => open.delete(socket)); }
		pipe(browser, far, toServer); pipe(far, browser, toBrowser);
	});
	const port = await listen(server);
	return { port, close: () => { for (const socket of open) socket.destroy(); server.close(); } };
}

/** What Caddy or nginx does in front of Wabi: HTTPS with HTTP/2 towards the browser, HTTP/1.1 towards Wabi. */
export async function secureProxy(target, folder, name) {
	const [key, cert] = [join(folder, 'made-up.key'), join(folder, 'made-up.crt')];
	execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '2', '-subj', `/CN=${name}`, '-addext', `subjectAltName=DNS:${name}`, '-keyout', key, '-out', cert], { stdio: 'ignore' });
	const agent = new http.Agent({ keepAlive: true });
	const onward = headers => Object.fromEntries([...Object.entries(headers).filter(([field]) => !field.startsWith(':')), ['host', headers[':authority'] ?? headers.host], ['x-forwarded-proto', 'https']]);
	const server = http2.createSecureServer({ key: readFileSync(key), cert: readFileSync(cert), allowHTTP1: true });
	server.on('request', (request, response) => {
		const asked = http.request({ agent, port: target, host: '127.0.0.1', method: request.method, path: request.url, headers: onward(request.headers) }, answer => {
			const headers = { ...answer.headers };
			for (const field of ['connection', 'keep-alive', 'transfer-encoding']) delete headers[field];
			response.writeHead(answer.statusCode, headers); answer.pipe(response);
		});
		asked.on('error', () => { if (!response.headersSent) response.writeHead(502); response.end(); });
		response.on('close', () => asked.destroy());
		request.pipe(asked);
	});
	server.on('upgrade', (request, socket, head) => {
		const far = net.connect(target, '127.0.0.1', () => {
			far.write(`${request.method} ${request.url} HTTP/1.1\r\n${Object.entries({ ...request.headers, 'x-forwarded-proto': 'https' }).map(([field, value]) => `${field}: ${value}\r\n`).join('')}\r\n`);
			far.write(head); socket.pipe(far).pipe(socket);
		});
		for (const end of [socket, far]) end.on('error', () => { socket.destroy(); far.destroy(); });
	});
	server.on('sessionError', () => {});
	const port = await listen(server);
	return { port, close: () => server.close() };
}
