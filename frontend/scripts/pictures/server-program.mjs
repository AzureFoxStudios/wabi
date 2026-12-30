// The Wabi server for the pictures. Building it takes a lot of time and memory, and GitHub builds it for
// every push anyway (core-browser-smokes.yml, job "server"). So it comes from there, once for each state
// of the Rust code, and stays in ~/.cache/wabi-pictures.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const project = fileURLToPath(new URL('../../../', import.meta.url));
export const cache = join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'wabi-pictures');
const REPOSITORY = 'AzureFoxStudios/wabi';

/** What the server is made of. The workflow names its artifact after these too. */
export const RUST = ['core', 'crates', 'Cargo.toml', 'Cargo.lock', 'rust-toolchain.toml'];

export const git = (args, folder = project) => execFileSync('git', args, { cwd: folder, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/** One name for one state of the Rust code, the same on every computer. */
export const rustState = (version = 'HEAD', folder = project) => createHash('sha256').update(RUST.map((path) => git(['rev-parse', `${version}:${path}`], folder)).join('\n')).digest('hex').slice(0, 16);

/** For a pull request GitHub builds the code as it is after the merge. Nothing when the two do not go together. */
function mergedState() {
	try { return [rustState(git(['merge-tree', '--write-tree', 'HEAD', 'origin/main']).split('\n')[0])]; } catch { return []; }
}

/** The path of a program that belongs to the Rust code of this folder. */
export function serverProgram(say = console.log) {
	if (process.env.WABI_SMOKE_SERVER_BINARY) return process.env.WABI_SMOKE_SERVER_BINARY;
	const own = 'Or build one (cargo build -p wabi-server) and name it: WABI_SMOKE_SERVER_BINARY=target/debug/wabi-server';
	if (process.platform !== 'linux' || process.arch !== 'x64') throw new Error(`The server GitHub builds runs only on Linux with an x64 processor.\n${own}`);
	const touched = git(['status', '--porcelain', '--', ...RUST]);
	if (touched) throw new Error(`The Rust code has changes without a commit:\n${touched}\nThe server for the pictures is the one GitHub built from your commits. Commit and push them.\n${own}`);
	const states = [...new Set([rustState(), ...mergedState()])], place = (state) => join(cache, 'server', state, 'wabi-server');
	const ready = states.map(place).find((path) => existsSync(path));
	if (ready) return ready;
	const gh = (...args) => execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
	let built;
	try {
		for (const state of states) built ??= JSON.parse(gh('api', `repos/${REPOSITORY}/actions/artifacts?name=wabi-server-${state}&per_page=20`)).artifacts.find((one) => !one.expired);
	} catch (error) {
		throw new Error(`The server for the pictures comes from GitHub, and "gh" did not get an answer: ${String(error.stderr || error.message).trim()}\nSign in with "gh auth login".\n${own}`);
	}
	if (!built) throw new Error(`GitHub has not built a server from this Rust code yet. Open a pull request (a draft will do), wait for "Build the app and a disposable Authority", and try again.\n${own}`);
	say(`Getting the server from GitHub (${Math.round(built.size_in_bytes / 1024 / 1024)} MB, once for this Rust code) …`);
	const program = place(built.name.replace('wabi-server-', '')), folder = dirname(program);
	mkdirSync(folder, { recursive: true });
	const parcel = mkdtempSync(join(folder, 'parcel-'));
	try {
		gh('run', 'download', String(built.workflow_run.id), '--repo', REPOSITORY, '--name', built.name, '--dir', parcel);
		execFileSync('tar', ['--zstd', '-xf', join(parcel, 'wabi-server.tar.zst'), '-C', parcel]);
		chmodSync(join(parcel, 'wabi-server'), 0o755);
		renameSync(join(parcel, 'wabi-server'), program);
	} finally { rmSync(parcel, { recursive: true, force: true }); }
	keepNewest(join(cache, 'server'), 6);
	return program;
}

/** The folders in the cache are large, so only so many stay. */
export function keepNewest(top, count) {
	const folders = readdirSync(top).map((name) => ({ path: join(top, name), at: statSync(join(top, name)).mtimeMs })).sort((a, b) => b.at - a.at);
	for (const { path } of folders.slice(count)) rmSync(path, { recursive: true, force: true });
}
