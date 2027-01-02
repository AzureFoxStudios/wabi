#!/usr/bin/env node
// Runs every browser check script in this directory that no other CI job runs, a few at a time.
//
//   node scripts/run-browser-checks.mjs [--jobs 2] [--part 1/4] [--list] [script name …]
//
// A script belongs to the run as soon as it imports Playwright: a new one is included unless it is
// named in EXCLUDED with a reason. Names given on the command line run even when excluded.
// Each script gets a virtual display of its own: two browser windows on one display take the focus
// from each other, which cancels drags and closes menus in the middle of a check. Without xvfb-run
// the scripts use your screen, one at a time.
// --part 2/4 runs the second quarter, so that several machines can share the work.
// The full-app scripts start a disposable Authority from WABI_SMOKE_SERVER_BINARY (default
// target/debug/wabi-server). WABI_SMOKE_CHROMIUM_PATH picks the browser (default: Playwright's).
import { spawn, spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { partOf } from './browser-check-part.mjs';

const here = fileURLToPath(new URL('./', import.meta.url));
const project = fileURLToPath(new URL('../../', import.meta.url));
// The longest, opened-place, takes about 5 minutes on GitHub's machines and more on a slow day.
const TIMEOUT_MS = 10 * 60_000;
// Now and then Chromium loses a question a script asked the page, and Playwright then says this instead
// of an answer. It tells nothing about the app, so that script runs again, at most twice, and the output
// says so. Every other failure counts at once. In December 2026 this came in 3 of 10 runs of all scripts,
// often at the same line. The cause is unknown: neither forced garbage collection nor a page that loads
// again brings it about, only a promise that nothing can ever settle.
// Scripts that go on after a failed step write its name in front ("WRONG home on both maps: page.evaluate: …").
const BROWSER_LOST_THE_QUESTION = /^(?:.*\s)?\S+: Resulting promise was garbage collected/m;

// `workflow`: that workflow runs the script itself (checked below, so the entry cannot go stale).
// Otherwise `reason` says why it is no pass/fail check of the current code.
// A script whose only workflow is path-filtered to its own files stays in this run, because the shared
// code it depends on can break it unseen.
const EXCLUDED = {
	'admin-panel-browser-smoke.mjs': { workflow: 'core-browser-smokes.yml' },
	'call-webkit-browser-smoke.mjs': { workflow: 'core-browser-smokes.yml' }, // also needs WebKit and a sound server
	'channel-access-browser-smoke.mjs': { workflow: 'core-browser-smokes.yml' },
	'channel-reorder-browser-smoke.mjs': { workflow: 'core-browser-smokes.yml' },
	'direct-dm-server-down-smoke.mjs': { workflow: 'core-browser-smokes.yml' },
	'dm-call-end-to-end.mjs': { workflow: 'core-browser-smokes.yml' },
	'dm-call-route-handshake-smoke.mjs': { workflow: 'core-browser-smokes.yml' },
	'e2ee-default-end-to-end.mjs': { workflow: 'core-browser-smokes.yml' },
	'e2ee-dm-open-speed-smoke.mjs': { workflow: 'core-browser-smokes.yml' },
	'interface-size-pictures.mjs': { workflow: 'interface-size.yml' },
	'login-entry-browser-smoke.mjs': { workflow: 'core-browser-smokes.yml' },
	'privacy-labels-browser-smoke.mjs': { workflow: 'core-browser-smokes.yml' },
	'public-route-boot-smoke.mjs': { workflow: 'core-browser-smokes.yml' },
	'reaction-roles-browser-smoke.mjs': { workflow: 'core-browser-smokes.yml' },
	'shared-notes-end-to-end.mjs': { workflow: 'core-browser-smokes.yml' },
	'storage-boundary-browser-smoke.mjs': { workflow: 'core-browser-smokes.yml' },
	'unread-badge-browser-smoke.mjs': { workflow: 'core-browser-smokes.yml' },
	'pwa-production-smoke.mjs': { workflow: 'frontend-checks.yml' },
	'office-workspace-browser-smoke.mjs': { workflow: 'office-workspace-checks.yml' }, // needs its Rust test host and converter
	'office-worker-browser.mjs': { workflow: 'office-worker-resources.yml' }, // also needs Firefox and its scale fixture
	'render-look-art.mjs': { reason: 'draws the art of the themes; it is not a check of the app' },
	'showcase-screenshots.mjs': { reason: 'takes the showcase pictures; it is not a check of the app' },
	'theme-token-dump.mjs': { reason: 'prints theme values for a person to read; it asserts nothing' },
	'volunteer-boosters-field.mjs': { reason: 'a field trial that needs a configuration file naming a second machine' }
};

/** Whether a step of the workflow starts the script; a comment or a path filter does not count. */
function runsIn(workflow, name) {
	return readFileSync(join(project, '.github/workflows', workflow), 'utf8').split('\n')
		.some(line => line.replace(/(^|\s)#.*/, '').includes(`node scripts/${name}`));
}

function refuse(message) {
	console.error(message);
	process.exit(2);
}

const args = process.argv.slice(2);
let jobs = 2, list = false, part = '1/1';
const named = [];
while (args.length) {
	const arg = args.shift();
	if (arg === '--jobs') jobs = Number(args.shift());
	else if (arg === '--part') part = args.shift();
	else if (arg === '--list') list = true;
	else if (arg.startsWith('-')) refuse(`Unknown option ${arg}`);
	else named.push(arg.split('/').at(-1));
}
if (!Number.isInteger(jobs) || jobs < 1) refuse('--jobs needs a whole number of 1 or more');

const found = readdirSync(here).filter(name => /\.(mjs|cjs|js|ts)$/.test(name)
	&& /^(?!\s*(?:\*|\/\/)).*(?:from|import|require)\s*\(?\s*['"]playwright(?:-core)?['"]/m.test(readFileSync(here + name, 'utf8'))
	&& name !== 'run-browser-checks.mjs').sort();
for (const [name, { workflow, reason }] of Object.entries(EXCLUDED)) {
	if (!found.includes(name)) refuse(`EXCLUDED names ${name}, which is not a browser check script here. Remove the entry.`);
	if (!workflow && !reason) refuse(`EXCLUDED needs a reason for ${name}`);
	if (workflow && !runsIn(workflow, name)) {
		refuse(`EXCLUDED says ${workflow} runs ${name}, but it does not. Remove the entry so this run covers it.`);
	}
}
for (const name of named) if (!found.includes(name)) refuse(`No browser check script named ${name}`);
const selected = partOf(named.length ? named : found.filter(name => !(name in EXCLUDED)), part);
if (!selected) refuse('--part needs the number of this part and of all parts, like 2/4');
if (list) {
	for (const name of selected) console.log(`run   ${name}`);
	if (!named.length) for (const [name, { workflow, reason }] of Object.entries(EXCLUDED)) console.log(`skip  ${name}: ${reason ?? `runs in ${workflow}`}`);
	process.exit(0);
}

const ownDisplay = spawnSync('xvfb-run', ['--help']).status === 0;
if (!ownDisplay && jobs > 1) {
	console.log('No xvfb-run here: running one script at a time on this screen.');
	jobs = 1;
}
const browser = process.env.WABI_SMOKE_CHROMIUM_PATH || chromium.executablePath();
if (!existsSync(browser)) refuse(`No Chromium at ${browser}. Run "npx playwright install chromium" or set WABI_SMOKE_CHROMIUM_PATH.`);
const authority = process.env.WABI_SMOKE_SERVER_BINARY || join(project, 'target/debug/wabi-server');
const scratch = mkdtempSync(join(tmpdir(), 'wabi-browser-checks-'));
// The scripts grew several names for the same two paths.
const shared = { ...process.env };
for (const key of ['WABI_SMOKE_CHROMIUM_PATH', 'WABI_CHROMIUM_PATH', 'PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH', 'READER_CHROMIUM_PATH', 'WABI_BROWSER_EXECUTABLE']) shared[key] = browser;
for (const key of ['WABI_SMOKE_SERVER_BINARY', 'WABI_DM_TEST_BINARY', 'WABI_CALL_TEST_BINARY']) shared[key] = authority;

const running = new Set();
/** Each script leads its own process group, so its browser and Authority stop with it. */
function stop(child) {
	try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
}
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { for (const child of running) stop(child); process.exit(1); });

function run(name, lane) {
	return new Promise(resolve => {
		const started = Date.now();
		let timedOut = false;
		// A file, not a pipe: a script that prints a lot and then fails would lose its last lines.
		const outputPath = join(scratch, `${name}.log`), outputFile = openSync(outputPath, 'w');
		const command = [process.execPath, here + name];
		if (ownDisplay) command.unshift('xvfb-run', '-a', '-n', String(100 + lane * 100)); // each lane searches its own numbers
		const child = spawn(command[0], command.slice(1), {
			cwd: join(here, '..'), detached: true, stdio: ['ignore', outputFile, outputFile],
			env: { ...shared, WABI_SMOKE_VITE_CACHE: join(scratch, `vite-${lane}`) }
		});
		running.add(child);
		closeSync(outputFile);
		const timer = setTimeout(() => { timedOut = true; stop(child); }, TIMEOUT_MS);
		const done = (code, note = '') => {
			clearTimeout(timer); running.delete(child); stop(child);
			let output = readFileSync(outputPath, 'utf8') + note;
			if (timedOut) output += `\nStopped after ${TIMEOUT_MS / 60_000} minutes.`;
			resolve({ name, passed: code === 0 && !timedOut, seconds: Math.round((Date.now() - started) / 1000), output });
		};
		child.on('error', error => done(1, error.stack));
		child.on('exit', code => done(code));
	});
}

const queue = [...selected], failed = [];
const started = Date.now();
await Promise.all(Array.from({ length: Math.min(jobs, queue.length) }, async (_, lane) => {
	for (let name; (name = queue.shift());) {
		let result = await run(name, lane);
		for (let again = 0; again < 2 && !result.passed && BROWSER_LOST_THE_QUESTION.test(result.output); again++) {
			console.log(`AGAIN ${name}: the browser lost a question after ${result.seconds}s\n${result.output.trimEnd()}\n---- end of a lost run`);
			result = await run(name, lane);
		}
		console.log(`${result.passed ? 'PASS' : 'FAIL'}  ${name}  ${result.seconds}s`);
		if (result.passed) continue;
		failed.push(name);
		console.log(`---- output of ${name}\n${result.output.trimEnd()}\n---- end of ${name}`);
	}
}));
rmSync(scratch, { recursive: true, force: true });
console.log(`\n${selected.length - failed.length} of ${selected.length} browser check scripts passed in ${Math.round((Date.now() - started) / 1000)}s.`);
if (failed.length) {
	console.log(`Failed: ${failed.join(', ')}`);
	process.exitCode = 1;
}
