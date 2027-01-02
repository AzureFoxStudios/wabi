#!/usr/bin/env node
// Takes the place of the server program: the live one runs behind it, and the page comes from frontend/build.
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import net from 'node:net';
const program = process.env.OWN_SERVER || '/opt/bench/wabi-server', oneBar = process.env.OWN_ONE_BAR || '/opt/bench/one-bar.mjs';
const args = process.argv.slice(2), at = args.indexOf('--port');
if (at < 0) { spawn(program, args, { stdio: 'inherit' }).on('exit', (code) => process.exit(code ?? 1)); }
else {
	const port = args[at + 1], free = net.createServer();
	await new Promise((done) => free.listen(0, '127.0.0.1', done));
	args[at + 1] = String(free.address().port);
	await new Promise((done) => free.close(done));
	const child = spawn('setpriv', ['--pdeathsig', 'KILL', program, ...args], { stdio: 'inherit' });
	child.on('exit', (code) => process.exit(code ?? 1));
	const copy = `/tmp/own-page-${port}.mjs`;
	writeFileSync(copy, readFileSync(oneBar, 'utf8').replace("server.listen(0, '127.0.0.1', resolve)", `server.listen(${port}, '127.0.0.1', resolve)`).replace('server.unref();', '').replace("path.includes('..')", "path.includes('..') || path.endsWith('.br')"));
	const { ownPage } = await import(copy);
	await ownPage(`http://127.0.0.1:${args[at + 1]}`, new URL('../frontend/build', import.meta.url).pathname);
}
