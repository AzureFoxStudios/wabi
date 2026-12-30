// The Wabi server for the pictures. Building it takes a lot of time and memory, and GitHub builds it for
// every push anyway (core-browser-smokes.yml, job "server"). So it comes from there, once for each state
// of the Rust code, and stays in ~/.cache/wabi-pictures.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const project = fileURLToPath(new URL('../../../', import.meta.url));
export const cache = join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'wabi-pictures');
const REPOSITORY = 'AzureFoxStudios/wabi';
const BUILD = 'Or build one (mkdir -p frontend/build && cargo build -p wabi-server) and name it: WABI_SMOKE_SERVER_BINARY=target/debug/wabi-server';

/** What the server is made of. The workflow names its artifact after these too. */
export const RUST = ['core', 'crates', 'Cargo.toml', 'Cargo.lock', 'rust-toolchain.toml'];

export const git = (args, folder = project) => execFileSync('git', args, { cwd: folder, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/** One name for one state of the Rust code, the same on every computer. */
export const rustState = (version = 'HEAD', folder = project) => createHash('sha256').update(git(['rev-parse', ...RUST.map((path) => `${version}:${path}`)], folder)).digest('hex').slice(0, 16);

/**
 * Every name a server with the Rust code of this branch may have. GitHub builds a pull request the way it is
 * after the merge, with main as it was at that moment. So the last places of main count too, the newest first.
 */
export function statesOf(version = 'HEAD', main = 'origin/main', folder = project) {
	const states = [rustState(version, folder)];
	let places = [], last;
	try { places = git(['rev-list', '--first-parent', '--max-count=40', `${version}..${main}`], folder).split('\n').filter(Boolean); } catch { /* there is no main here */ }
	for (const place of places) try {
		const there = rustState(place, folder);
		if (there !== last) states.push(rustState(git(['merge-tree', '--write-tree', version, place], folder).split('\n')[0], folder));
		last = there;
	} catch { /* these two do not go together */ }
	return [...new Set(states)];
}

/** Whether one may run it: a pull request from somebody else's copy of the repository can carry any program under any name. */
export const isOurs = ({ expired, workflow_run: run }) => !expired && Boolean(run?.repository_id) && run.head_repository_id === run.repository_id;

/** The program for the first of these states GitHub has one for. Nothing when it has none. */
function fromGitHub(states, say) {
	const place = (state) => join(cache, 'server', state, 'wabi-server'), ready = states.map(place).find((path) => existsSync(path));
	if (ready) return ready;
	const gh = (...args) => execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
	let built;
	try {
		for (const state of states) built ??= JSON.parse(gh('api', `repos/${REPOSITORY}/actions/artifacts?name=wabi-server-${state}&per_page=20`)).artifacts.find(isOurs);
	} catch (error) {
		throw new Error(`The server for the pictures comes from GitHub, and "gh" got no answer: ${String(error.stderr || error.message).trim()}\nSign in with "gh auth login".\n${BUILD}`);
	}
	if (!built) return;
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

/** The commit a server was built from. A program somebody built by hand doesn't say. */
const commitOf = (program) => { try { return JSON.parse(execFileSync(program, ['--build-info'], { encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'] })).sourceRevision ?? undefined; } catch { return undefined; } };

/**
 * The server for the pictures: the `path` of its program and `from`, the commit whose Rust code it has, if anybody knows.
 * `older` is the commit of a "before". When there is no server for that one, it gets the one of this branch.
 */
export function serverProgram(older, say = console.log) {
	const named = (older && process.env.WABI_SMOKE_SERVER_BINARY_BEFORE) || process.env.WABI_SMOKE_SERVER_BINARY;
	if (named) {
		const path = [resolve(named), join(project, named)].find((path) => existsSync(path));
		if (!path) throw new Error(`There is no server at ${named}.`);
		return { path, from: commitOf(path) };
	}
	if (process.platform !== 'linux' || process.arch !== 'x64') throw new Error(`The server GitHub builds runs only on Linux with an x64 processor.\n${BUILD}`);
	if (older) {
		let path;
		if (missing(older)?.length !== 0) try { path = fromGitHub([rustState(older)], say); } catch { /* then the one of this branch has to do */ }
		return path ? { path, from: older } : serverProgram(undefined, say);
	}
	const touched = git(['status', '--porcelain', '--', ...RUST]);
	if (touched) throw new Error(`The Rust code has changes without a commit:\n${touched}\nThe server for the pictures is the one GitHub built from your commits. Commit and push them.\n${BUILD}`);
	const path = fromGitHub(statesOf(), say);
	if (!path) throw new Error(`GitHub has no server from this Rust code. It builds one for a pull request (a draft will do): the job is "Build the app and a disposable Authority". It keeps it for 14 days. If main has moved on since: git fetch\n${BUILD}`);
	return { path, from: 'HEAD' };
}

/** The Rust files a server built `from` that commit does not have as they are in `version`, or in this folder now. Undefined when nobody can tell. */
export function missing(from, version) {
	if (!from) return;
	try { return git(['diff', '--name-only', from, ...(version ? [version] : []), '--', ...RUST]).split('\n').filter((path) => path && !/\/(?:tests|benches|examples)\/|\.md$/.test(path)); } catch { /* Git does not know that commit here */ }
}

/** What to say about `what` when its server may have other Rust code than the version it shows: what that changes is not on a picture. */
export function remarkOn(what, { from }, version) {
	const files = missing(from, version), mine = version ? version.slice(0, 9) : 'this branch';
	if (!files) return `${what} was taken with a server that ${from ? `was built from ${from.slice(0, 9)}, which Git does not know here` : 'does not say what it was built from'}. If the Rust code of ${mine} is another one, what that changes is not on it.`;
	if (files.length) return `${what} was taken with a server ${from === 'HEAD' ? 'of this branch' : `from ${from.slice(0, 9)}`}. These Rust files are other ones in ${mine}, and what that changes is not on it:
  ${files.slice(0, 5).join('\n  ')}${files.length > 5 ? `\n  and ${files.length - 5} more` : ''}
If it matters, name another server: WABI_SMOKE_SERVER_BINARY${version ? '_BEFORE' : ''}=<program>`;
}

/** The folders in the cache are large, so only so many stay, and what somebody has used in the last two hours. */
export function keepNewest(top, count) {
	const folders = readdirSync(top).map((name) => ({ path: join(top, name), at: statSync(join(top, name)).mtimeMs })).sort((a, b) => b.at - a.at);
	for (const { path, at } of folders.slice(count)) if (Date.now() - at > 7_200_000) rmSync(path, { recursive: true, force: true });
}
