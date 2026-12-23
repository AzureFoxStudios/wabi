// An empty Wabi server for one browser check: its own port and data folder, gone afterwards.
// WABI_E2E_URL names a server to use instead. It must be empty; never point it at one in use.
// `files` ({name: text}) are put in the data folder before it starts; that needs a server of its own.
// `data` is its data folder, for a check that damages a settings file; null with WABI_E2E_URL.
// WABI_SMOKE_SERVER_BINARY names the program to start (default target/debug/wabi-server).
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export async function emptyServer({ files } = {}) {
	if (process.env.WABI_E2E_URL && !files) return { origin: new URL(process.env.WABI_E2E_URL).origin, data: null, stop: async () => {} };
	const folder = await mkdtemp(join(tmpdir(), 'wabi-empty-server-'));
	if (files) await mkdir(join(folder, 'data'));
	for (const [name, text] of Object.entries(files ?? {})) await writeFile(join(folder, 'data', name), text);
	const listener = net.createServer();
	await new Promise((resolve) => listener.listen(0, '127.0.0.1', resolve));
	const { port } = listener.address();
	await new Promise((resolve) => listener.close(resolve));
	const origin = `http://127.0.0.1:${port}`;
	const program = process.env.WABI_SMOKE_SERVER_BINARY || fileURLToPath(new URL('../../target/debug/wabi-server', import.meta.url));
	const child = spawn(program, ['--data-dir', join(folder, 'data'), '--host', '127.0.0.1', '--port', String(port)],
		{ cwd: folder, env: { PATH: process.env.PATH, WABI_LOG_DIR: join(folder, 'logs') }, stdio: 'ignore' });
	let failure;
	child.once('error', (error) => { failure = error; });
	const ended = new Promise((resolve) => { child.once('exit', resolve); child.once('error', resolve); });
	// A check that throws before it stops the server must not leave it running.
	const kill = () => child.kill('SIGKILL');
	process.once('exit', kill);
	const stop = async () => {
		kill();
		await ended;
		process.removeListener('exit', kill);
		await rm(folder, { recursive: true, force: true });
	};
	for (let attempt = 0; attempt < 150; attempt++) {
		if (failure || child.exitCode !== null) break;
		if (await fetch(`${origin}/readyz`).then((response) => response.ok, () => false)) return { origin, data: join(folder, 'data'), stop };
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	await stop();
	throw failure ?? new Error(`${program} did not get ready`);
}
