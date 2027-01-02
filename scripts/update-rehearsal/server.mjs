// Starts, stops and kills Wabi servers on this machine, each in a folder of
// its own. Nothing here can reach another machine: the only address ever used
// is 127.0.0.1 on a free port that this file picks.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';

export const pause = ms => new Promise(done => setTimeout(done, ms));
export const argument = name => { const at = process.argv.indexOf(name); return at > 0 ? process.argv[at + 1] : undefined; };

/** Refuses every address that is not this machine. */
export function onlyThisMachine(address) {
	const { protocol, hostname, username } = new URL(address);
	assert.ok(protocol === 'http:' && hostname === '127.0.0.1' && !username, `Refused: ${hostname} is not this machine (only http://127.0.0.1 is allowed).`);
	return address;
}

/** The two server programs. An address in their place is refused by name. */
export async function twoPrograms(usage) {
	const paths = [];
	for (const name of ['--old', '--new']) {
		const given = argument(name);
		assert.ok(given, usage);
		assert.ok(!/^[a-z][a-z0-9+.-]*:|^[^/]*@/i.test(given), `Refused: ${name} takes a program file on this machine, not an address.`);
		const path = resolve(given);
		const found = await stat(path).catch(() => null);
		assert.ok(found?.isFile() && found.mode & 0o111, `${name}: ${path} is not a program that can be run.`);
		paths.push(path);
	}
	assert.notEqual(await sha256(paths[0]), await sha256(paths[1]), 'Both programs are the same file: nothing would be rehearsed.');
	return paths;
}

export const sha256 = async path => createHash('sha256').update(await readFile(path)).digest('hex');

/** A folder only this run uses. */
export async function workFolder(prefix) {
	const parent = resolve(argument('--work') ?? tmpdir());
	await mkdir(parent, { recursive: true });
	return realpath(await mkdtemp(join(parent, prefix)));
}

/** Below the range that outgoing connections take theirs from, so a server gets its port back after a restart. */
export async function freePort() {
	for (;;) {
		const port = 20_000 + Math.floor(Math.random() * 12_000);
		if (await isFree(port)) return port;
	}
}
const isFree = port => new Promise(done => { const test = net.createServer(); test.once('error', () => done(false)); test.listen(port, '127.0.0.1', () => test.close(() => done(true))); });

/** The trial itself failed. That says nothing about the server. */
export class TrialFailed extends Error {}

const running = new Set();
/** Only the servers this run started. */
export const killAll = () => { for (const child of running) child.kill('SIGKILL'); };
process.on('exit', killAll);
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => process.exit(1));

/** The environment is written out in full, so nothing of the caller's reaches a server. */
export function serverSettings(home, extra = {}) {
	return {
		PATH: process.env.PATH, HOME: home,
		WABI_UPLOADS_DIR: `${home}/uploads`, WABI_LOG_DIR: `${home}/logs`,
		// The documented setting (docs/deployment/INSTALL.md); one address does the work of a whole community here.
		WABI_RATE_LIMIT_RPS: '1000000', WABI_RATE_LIMIT_BURST: '1000000',
		WABI_PROJECT_WORKERS_ENABLED: '1', WABI_FIELD_PILOT: '1',
		...extra
	};
}

let starts = 0;
/** A data folder keeps one address through every start and every copy, as a real server does: AI sign-ins are tied to it. */
async function portOf(home) {
	const kept = await readFile(`${home}/port`, 'utf8').catch(() => '');
	if (kept) return Number(kept);
	const port = await freePort();
	await writeFile(`${home}/port`, String(port));
	return port;
}
/** The server, or `{ refusal }` with the words it gave when it did not start. */
export async function open(program, home, { env, seconds = 300, dataDir = `${home}/data` } = {}) {
	await mkdir(home, { recursive: true });
	const port = await portOf(home);
	// Another server on this port would answer in the place of the one that is meant.
	if (!await isFree(port)) throw new TrialFailed(`Port ${port} is taken by another program; ${home} has to have it to itself.`);
	const began = performance.now();
	const child = spawn(program, ['--data-dir', dataDir, '--host', '127.0.0.1', '--port', String(port)], {
		cwd: home, env: serverSettings(home, env), stdio: ['ignore', 'pipe', 'pipe']
	});
	running.add(child);
	let output = '';
	const log = createWriteStream(`${home}/process-${++starts}.log`, { mode: 0o600 });
	for (const stream of [child.stdout, child.stderr]) stream.on('data', text => { output = (output + text).slice(-400_000); log.write(text); });
	const exited = new Promise(done => child.once('exit', done)).then(() => { running.delete(child); log.end(); });
	const origin = onlyThisMachine(`http://127.0.0.1:${port}`);
	while (performance.now() - began < seconds * 1000) {
		if (child.exitCode !== null || child.signalCode) {
			await exited;
			const plain = output.replace(/\u001b\[[0-9;]*m/g, '');
			const words = plain.split('\n').filter(line => /error|corrupt|unknown record|refus|panicked|invalid|missing/i.test(line)).slice(-6).join('\n');
			return { refusal: words || plain.slice(-800), home, program };
		}
		try {
			if ((await fetch(`${origin}/readyz`)).ok) return { child, origin, home, dataDir, program, exited, port, readyMs: performance.now() - began, since: performance.now(), output: () => output };
		} catch { /* Starting. */ }
		await pause(5);
	}
	child.kill('SIGKILL');
	throw new TrialFailed(`The server was not ready after ${seconds} seconds; see ${home}/process-${starts}.log`);
}

export async function start(program, home, options) {
	const server = await open(program, home, options);
	assert.ok(server.origin, `The server did not start: ${server.refusal}`);
	return server;
}

/** What the new version says at every start when something may be missing in the older files. It says so a moment after the start, so this can wait. */
export async function aboutTheMove(server, tries = 0) {
	const told = () => server.output().split('\n').find(line => line.startsWith('Wabi: The files of the older version')) ?? '';
	for (; tries > 0 && !told(); tries--) await pause(100);
	return told();
}

/** The good way: SIGTERM, as Ctrl+C and `docker compose stop` do. Returns how long it took. */
export async function stop(server) {
	// In its first instants a server does not listen for the signal yet and ends as in a crash.
	if (performance.now() - server.since < 500) await pause(500);
	server.stopping = true;
	const began = performance.now();
	server.child.kill('SIGTERM');
	const hung = setTimeout(() => server.child.kill('SIGKILL'), 60_000);
	await server.exited;
	clearTimeout(hung);
	server.leaving?.(); // Their guests were connected until the end, as people are on the day of an update.
	assert.equal(server.child.exitCode, 0, `the server stops by itself with exit code 0 (signal: ${server.child.signalCode})`);
	return performance.now() - began;
}

/** The hard way: no chance to finish anything. */
export async function killHard(server) {
	server.stopping = true;
	server.child.kill('SIGKILL');
	await server.exited;
	server.leaving?.();
}

export async function copyHome(from, to) {
	await cp(from, to, { recursive: true, preserveTimestamps: true });
	return to;
}

/** Every file below a folder with its size and fingerprint. */
export async function fingerprints(folder) {
	const list = {};
	for (const entry of await readdir(folder, { recursive: true, withFileTypes: true }).catch(() => [])) {
		if (!entry.isFile()) continue;
		const path = join(entry.parentPath, entry.name);
		list[relative(folder, path)] = await sha256(path);
	}
	return list;
}

// The files that are not as they were `before` (from `fingerprints`), or not there any more. Two
// kinds change when somebody only looks: a lock names the program that has it, and SQLite writes
// its index of a write-ahead log (`-shm`) again before it reads the log.
export async function touched(folder, before) {
	const now = await fingerprints(folder);
	return Object.keys({ ...before, ...now }).filter(name => before[name] !== now[name] && !/(\.lock|-shm)$/.test(name));
}

export const throwAway = home => rm(home, { recursive: true, force: true });
export const newSecret = () => randomBytes(32).toString('hex');
