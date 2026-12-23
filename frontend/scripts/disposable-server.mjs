// An empty Wabi server for one browser check: its own port and data folder, gone afterwards.
// WABI_E2E_URL names a server to use instead. It must be empty; never point it at one in use.
// `files` ({name: text}) are put in the data folder before it starts; that needs a server of its own.
// `data` is its data folder, for a check that damages a settings file; null with WABI_E2E_URL.
// `env` adds environment variables; `folder` is a folder with a `data` folder made beforehand; `logs` is the folder the server writes its log to.
// `restart(change)` stops it, lets `change(dataFolder)` edit its files and starts it again at the same address.
// WABI_SMOKE_SERVER_BINARY names the program to start (default target/debug/wabi-server).
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export async function emptyServer({ files, env = {}, folder: given } = {}) {
	if (process.env.WABI_E2E_URL && !files) return { origin: new URL(process.env.WABI_E2E_URL).origin, data: null, logs: null, stop: async () => {} };
	const folder = given ?? await mkdtemp(join(tmpdir(), 'wabi-empty-server-'));
	if (files) await mkdir(join(folder, 'data'), { recursive: true });
	for (const [name, text] of Object.entries(files ?? {})) await writeFile(join(folder, 'data', name), text);
	const listener = net.createServer();
	await new Promise((resolve) => listener.listen(0, '127.0.0.1', resolve));
	const { port } = listener.address();
	await new Promise((resolve) => listener.close(resolve));
	const origin = `http://127.0.0.1:${port}`;
	const program = process.env.WABI_SMOKE_SERVER_BINARY || fileURLToPath(new URL('../../target/debug/wabi-server', import.meta.url));
	let child, ended, failure;
	const kill = () => child.kill('SIGKILL');
	// A check that throws before it stops the server must not leave it running.
	process.once('exit', kill);
	const stop = async () => {
		kill();
		await ended;
		process.removeListener('exit', kill);
		await rm(folder, { recursive: true, force: true });
	};
	const start = async () => {
		child = spawn(program, ['--data-dir', join(folder, 'data'), '--host', '127.0.0.1', '--port', String(port)],
			{ cwd: folder, env: { PATH: process.env.PATH, WABI_LOG_DIR: join(folder, 'logs'), ...env }, stdio: 'ignore' });
		child.once('error', (error) => { failure = error; });
		ended = new Promise((resolve) => { child.once('exit', resolve); child.once('error', resolve); });
		for (let attempt = 0; attempt < 150; attempt++) {
			if (failure || child.exitCode !== null) break;
			if (await fetch(`${origin}/readyz`).then((response) => response.ok, () => false)) return;
			await new Promise((resolve) => setTimeout(resolve, 100));
		}
		await stop();
		throw failure ?? new Error(`${program} did not get ready`);
	};
	const restart = async (change = async () => {}) => {
		kill();
		await ended;
		await change(join(folder, 'data'));
		await start();
	};
	await start();
	return { origin, data: join(folder, 'data'), logs: join(folder, 'logs'), stop, restart };
}
