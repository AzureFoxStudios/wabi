#!/usr/bin/env node
// One way to run Wabi's checks. What each is for and what a failure means: docs/testing/RUN_THE_CHECKS.md
//
//   node scripts/check.mjs               the quick ones, a few minutes
//   node scripts/check.mjs all           everything that GitHub runs and this computer can
//   node scripts/check.mjs unit types    only these
//   node scripts/check.mjs --list
//
// One after the other, also after a failure, so that one run shows every problem. It installs and
// deletes nothing. A failure is a failure: nothing here is called "known" or "to be expected".
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, openSync, closeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const tests = join(root, 'core/crates/wabi-server/tests');
/** The Lore tests are switched off without that feature, so the server run does not hold them. */
const loreTests = () => readdirSync(tests).filter((name) => name.endsWith('.rs') && readFileSync(join(tests, name), 'utf8').includes('feature = "wabi-lore"')).map((name) => name.slice(0, -3));
const scriptTests = () => readdirSync(join(root, 'scripts/tests')).filter((name) => name.endsWith('.test.mjs')).map((name) => `scripts/tests/${name}`);
const web = (command, env) => ({ command, in: 'frontend', needs: 'frontend/node_modules', env });

/** Name: what it looks at, whether it is quick, and its commands (`command` is run without a shell). */
const CHECKS = {
	records: { about: 'documents, set-up scripts and records say what the code does', quick: true, steps: () => [{ command: ['python3', '-m', 'unittest', 'discover', '-s', 'scripts/tests', '-p', 'test_*.py'] }] },
	changes: { about: 'every change to the app has a change note, and a picture when people can see it', quick: true, steps: () => [{ command: ['node', 'scripts/changes.mjs', 'check', '--base', 'origin/main'] }] },
	scripts: { about: 'the helper programs in scripts/', quick: true, steps: () => [{ command: ['node', '--test', ...scriptTests()] }] },
	private: { about: 'no private addresses, no data of a running server, no unpinned programs', quick: true, steps: () => [
		{ command: ['python3', 'scripts/security/private_details_check.py'] },
		{ command: ['python3', 'scripts/check-runtime-files.py'] },
		{ command: ['python3', 'scripts/security/supply_chain_check.py', '--root', '.', '--mode', 'advisory'] },
		{ command: ['python3', 'scripts/security/pin_actions.py', '--check'] }
	] },
	languages: { about: 'every text is there in English, Spanish and Thai', quick: true, steps: () => [web(['node', 'scripts/check-i18n.mjs'])] },
	unit: { about: 'the web app, piece by piece', quick: true, steps: () => [
		web(['bun', 'test', '--isolate', 'src/lib']),
		web(['bun', 'test', 'src/lib/business/calendarOccurrences.test.ts', 'src/lib/business/calendarForm.test.ts'], { TZ: 'America/New_York' })
	] },
	types: { about: 'the web app fits together', quick: true, steps: () => [web(['bun', 'run', 'check'])] },
	server: { about: 'the server, the database and the terminal client', steps: () => [{ command: ['cargo', 'test', '--locked', '--workspace', '--no-fail-fast'] }] },
	lore: { about: 'the server with Lore', steps: () => [
		{ command: ['cargo', 'test', '--locked', '-p', 'wabi-server', '--features', 'wabi-lore', '--lib', '--', 'lore'] },
		{ command: ['cargo', 'test', '--locked', '-p', 'wabi-server', '--features', 'wabi-lore', '--no-fail-fast', ...loreTests().flatMap((name) => ['--test', name])] }
	] },
	'power-loss': { about: 'the database when the power goes', steps: () => [
		{ command: ['cargo', 'test', '--locked', '-p', 'wabidb', '--features', 'test-harness', '--lib', 'tests::power_loss', '--', '--ignored'] },
		{ command: ['cargo', 'test', '--locked', '-p', 'wabidb', '--features', 'test-harness', '--lib'] }
	] },
	browser: { about: 'the real app in a real browser, against servers of its own', steps: () => {
		// The page and the server have to carry the same mark, or the app says it is out of date.
		const env = { WABI_SOURCE_REVISION: spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).stdout.trim(), STATIC_BUILD: '1' };
		return [
			web(['npm', 'run', 'build'], env),
			web(['node', 'scripts/check-first-visit.mjs']),
			{ command: ['cargo', 'build', '--locked', '-p', 'wabi-server', '--bin', 'wabi-server'], env },
			web(['node', 'scripts/run-browser-checks.mjs'], env)
		];
	} }
};

const asked = process.argv.slice(2);
if (asked.includes('--list') || asked.includes('--help')) {
	for (const [name, { about, quick }] of Object.entries(CHECKS)) console.log(`${name.padEnd(11)}${quick ? 'quick  ' : '       '}${about}`);
	process.exit(0);
}
const unknown = asked.filter((name) => name !== 'all' && !(name in CHECKS));
if (unknown.length) {
	console.error(`There is no check called ${unknown.join(', ')}. Known: ${Object.keys(CHECKS).join(', ')}, all`);
	process.exit(2);
}
const chosen = Object.keys(CHECKS).filter((name) => (asked.includes('all') ? true : asked.length ? asked.includes(name) : CHECKS[name].quick));
const logs = mkdtempSync(join(tmpdir(), 'wabi-checks-'));
const results = [];
for (const name of chosen) {
	const log = join(logs, `${name}.log`), began = Date.now();
	process.stdout.write(`…      ${name}: ${CHECKS[name].about}\n`);
	let why = '';
	for (const step of CHECKS[name].steps()) {
		if (step.needs && !existsSync(join(root, step.needs))) { why = `${step.needs} is missing: run "npm ci" in frontend first`; break; }
		const out = openSync(log, 'a');
		const { status, error, signal } = spawnSync(step.command[0], step.command.slice(1), { cwd: join(root, step.in ?? '.'), env: { ...process.env, ...step.env }, stdio: ['ignore', out, out] });
		closeSync(out);
		if (error?.code === 'ENOENT') { why = `the program ${step.command[0]} is not installed`; break; }
		// The other steps of a check still run, except where the next one needs this one's result.
		if (status !== 0) { why ||= `${step.command.slice(0, 4).join(' ')} … ended with ${status ?? signal}`; if (name === 'browser') break; }
	}
	results.push(!why);
	console.log(`${why ? 'FAIL' : 'PASS'}   ${name}  ${Math.round((Date.now() - began) / 1000)}s${why ? `\n       ${why}\n       ${log}` : ''}`);
	if (why && existsSync(log)) console.log(readFileSync(log, 'utf8').trimEnd().split('\n').slice(-15).map((line) => `       | ${line.slice(0, 200)}`).join('\n'));
}
const failed = results.filter((passed) => !passed).length;
const left = Object.keys(CHECKS).filter((name) => !chosen.includes(name));
console.log(`\n${results.length - failed} of ${results.length} passed.${left.length ? ` Not run: ${left.join(', ')}.` : ''}`);
process.exit(failed ? 1 : 0);
