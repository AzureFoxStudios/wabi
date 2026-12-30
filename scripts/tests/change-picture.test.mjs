import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { MARGIN, SMALLEST, arrange, cutOut } from '../../frontend/scripts/pictures/camera.mjs';
import { commit, holds, twinOf } from '../../frontend/scripts/pictures/ready.mjs';
import { git, isOurs, missing, remarkOn, rustState, serverProgram, statesOf } from '../../frontend/scripts/pictures/server-program.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const view = { width: 1280, height: 800 };
const box = (x, y, width, height) => ({ x, y, width, height });
const right = (cut) => cut.x + cut.width, bottom = (cut) => cut.y + cut.height;

test('the picture shows the part and a margin around it', () => {
	assert.deepEqual(cutOut([box(300, 100, 600, 400)], view), box(300 - MARGIN, 100 - MARGIN, 600 + 2 * MARGIN, 400 + 2 * MARGIN));
	assert.deepEqual(cutOut([box(300, 100, 600, 100), box(500, 500, 700, 100)], view), box(280, 80, 940, 540), 'two parts, and all between them');
	assert.deepEqual(cutOut([box(0, 0, 1280, 800)], view), box(0, 0, 1280, 800), 'it ends with the window');
});

test('a small part and a flat one get more of the page', () => {
	const small = cutOut([box(600, 400, 30, 30)], view);
	assert.deepEqual([small.width, small.height], [SMALLEST.width, SMALLEST.height]);
	const flat = cutOut([box(200, 700, 1000, 60)], view);
	assert.equal(flat.width / flat.height, 2);
	const inPair = cutOut([box(200, 700, 1000, 60)], view, MARGIN, undefined, 4);
	assert.equal(inPair.width / inPair.height, 4, 'two of them stand one above the other');
	assert.equal(bottom(flat), 800, 'at the edge of the window the rest comes from the other side');
});

test('the edges go beside words, pictures and buttons, not through them', () => {
	const part = box(300, 200, 600, 400), above = box(320, 170, 200, 18), tall = box(910, 260, 40, 40);
	const cut = cutOut([part], view, MARGIN, { things: [above, tall], areas: [] });
	assert(cut.y >= bottom(above) || cut.y <= above.y, `${cut.y} cuts the line above`);
	assert(right(cut) <= tall.x || right(cut) >= right(tall), `${right(cut)} cuts the picture beside`);
	assert(cut.y <= part.y && right(cut) >= right(part), 'and the part stays whole');
	const close = box(320, 632, 200, 18);
	assert(bottom(cutOut([part], view, MARGIN, { things: [close], areas: [] })) <= close.y || bottom(cutOut([part], view, MARGIN, { things: [close], areas: [] })) >= bottom(close) + 4, 'nor right along them');
	const everywhere = Array.from({ length: 90 }, (_, n) => box(300, n * 2, 600, 40));
	assert(cutOut([part], view, MARGIN, { things: everywhere, areas: [] }).y <= part.y, 'also when there is no good place');
});

test('no narrow strip stays of what stands beside the part', () => {
	const sidebar = box(0, 0, 280, 800), part = box(280, 100, 800, 500);
	assert.equal(cutOut([part], view, MARGIN, { things: [], areas: [sidebar] }).x, 280);
	assert.equal(cutOut([box(300, 100, 780, 500)], view, MARGIN, { things: [], areas: [sidebar] }).x, 280);
});

test('one picture stands alone; two have names, beside each other or one above the other', () => {
	assert.deepEqual(arrange([{ width: 800, height: 500 }]), { width: 800, height: 500, places: [{ x: 0, y: 0 }] });
	const phones = arrange([{ width: 390, height: 600 }, { width: 390, height: 500 }]);
	assert(phones.places[1].x > phones.places[0].x + 390 && phones.places[1].y === phones.places[0].y);
	const strips = arrange([{ width: 1000, height: 300 }, { width: 900, height: 320 }]);
	assert(strips.places[1].y > strips.places[0].y + 300 && strips.places[1].x === strips.places[0].x);
	for (const plan of [phones, strips]) assert(plan.places.every((place) => place.x > 0 && place.y >= plan.name));
	assert.deepEqual([strips.width > 1000, strips.height > 620], [true, true]);
});

test('the command says what is missing before it starts anything', () => {
	const run = (...args) => spawnSync(process.execPath, [`${root}scripts/changes.mjs`, 'picture', ...args], { encoding: 'utf8' });
	assert.deepEqual([run().status, run('--help').status, run('--big', 'a').status], [2, 0, 2]);
	const gone = run('changes/next/no-such-note.md');
	assert.equal(gone.status, 1);
	assert.match(gone.stderr, /no note .*changes\/next\/no-such-note\.md/);
	assert.equal(existsSync(`${root}changes/next/no-such-note.mjs`), false);
});

test('the same Rust code has the same name, as a commit and as what a merge would give', () => {
	assert.match(rustState(), /^[0-9a-f]{16}$/);
	assert.equal(rustState(git(['rev-parse', 'HEAD^{tree}'])), rustState());
});

test('a pull request finds the server GitHub built for it, also after main has moved on', () => {
	const folder = mkdtempSync(join(tmpdir(), 'wabi-states-')), at = (...args) => git(['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', ...args], folder);
	const write = (path, text, message) => { writeFileSync(join(folder, path), text); at('add', '-A'); at('commit', '-qm', message); };
	try {
		at('init', '-q', '-b', 'main');
		for (const path of ['core', 'crates', 'frontend']) mkdirSync(join(folder, path));
		for (const path of ['core/a.rs', 'crates/b.rs', 'Cargo.toml', 'Cargo.lock', 'rust-toolchain.toml']) writeFileSync(join(folder, path), 'one');
		write('frontend/page', 'one', 'start');
		at('switch', '-qc', 'work');
		write('core/a.rs', 'mine', 'my Rust code');
		const built = []; // what GitHub built at each place of main
		for (const [path, text] of [['crates/b.rs', 'two'], ['frontend/page', 'two'], ['crates/b.rs', 'three']]) {
			at('switch', '-q', 'main');
			write(path, text, `${path} ${text}`);
			at('switch', '-qd', 'work');
			at('merge', '-q', '--no-edit', 'main');
			built.push(rustState('HEAD', folder));
		}
		const names = statesOf('work', 'main', folder);
		assert.deepEqual(names, [rustState('work', folder), built[2], built[0]], 'its own, then the newest merge first');
		assert.equal(built[1], built[0], 'a change in the frontend needs no other server');
		assert.deepEqual(statesOf('work', 'nowhere', folder), [rustState('work', folder)], 'also without a main');
		at('switch', '-q', 'main');
		write('core/a.rs', 'theirs', 'the same place');
		assert.deepEqual(statesOf('work', 'main', folder), names, 'also when the two do not go together any more');
	} finally { rmSync(folder, { recursive: true, force: true }); }
});

test('only a program from this repository is run, not one from a stranger', () => {
	const from = (head) => ({ expired: false, workflow_run: { id: 1, repository_id: 7, head_repository_id: head } });
	assert.deepEqual([isOurs(from(7)), isOurs(from(8)), isOurs({ ...from(7), expired: true }), isOurs({ expired: false })], [true, false, false, false]);
});

test('a named server is found from where it was typed, and says when it is not there', () => {
	const kept = { ...process.env };
	try {
		process.env.WABI_SMOKE_SERVER_BINARY = 'scripts/changes.mjs';
		assert(isAbsolute(serverProgram().path) && existsSync(serverProgram().path));
		process.env.WABI_SMOKE_SERVER_BINARY_BEFORE = 'README.md';
		assert.match(serverProgram('HEAD').path, /README\.md$/, 'the one for "before"');
		assert.match(serverProgram().path, /changes\.mjs$/);
		process.env.WABI_SMOKE_SERVER_BINARY = 'target/nothing/here';
		assert.throws(() => serverProgram(), /There is no server at target\/nothing\/here/);
	} finally { for (const key of ['WABI_SMOKE_SERVER_BINARY', 'WABI_SMOKE_SERVER_BINARY_BEFORE']) if (kept[key] === undefined) delete process.env[key]; else process.env[key] = kept[key]; }
	assert.throws(() => commit('no-such-commit'), /Git knows no commit "no-such-commit" here/);
});

test('what a server lacks is said, and also that nobody can tell', () => {
	const head = git(['rev-parse', 'HEAD']);
	assert.deepEqual([missing(head, head), remarkOn('It', { from: head }, head)], [[], undefined]);
	assert.match(remarkOn('It', {}), /It was taken with a server that does not say what it was built from\./);
	assert.match(remarkOn('It', { from: '0123456789abcdef' }), /built from 012345678, which Git does not know here\./);
});

test('only packages that npm has finished with, and that are the ones of this version, are lent', () => {
	const folder = mkdtempSync(join(tmpdir(), 'wabi-packages-')), list = { packages: { '': { name: 'app' }, 'node_modules/vite': { version: '7.1.0' }, 'node_modules/only-on-a-mac': { version: '1.0.0', optional: true } } };
	const installed = (packages) => writeFileSync(join(folder, 'node_modules/.package-lock.json'), JSON.stringify({ packages }));
	try {
		mkdirSync(join(folder, 'node_modules/vite'), { recursive: true });
		assert.equal(holds(folder, list), false, 'npm is still at it');
		installed({ 'node_modules/vite': { version: '7.1.0' } });
		assert.equal(holds(folder, list), true);
		installed({ 'node_modules/vite': { version: '7.0.9' } });
		assert.equal(holds(folder, list), false, 'an older one');
	} finally { rmSync(folder, { recursive: true, force: true }); }
});

test('borrowed packages are a folder of their own: emptying it leaves the other one whole', () => {
	const top = mkdtempSync(join(tmpdir(), 'wabi-twin-')), from = join(top, 'from'), to = join(top, 'to');
	try {
		for (const folder of ['vite/bin', '.bin', '.vite/deps']) mkdirSync(join(from, folder), { recursive: true });
		writeFileSync(join(from, 'vite/bin/vite.js'), 'vite');
		writeFileSync(join(from, '.vite/deps/x'), 'compiled there');
		writeFileSync(join(from, '.package-lock.json'), 'what npm did');
		symlinkSync('../vite/bin/vite.js', join(from, '.bin/vite'));
		twinOf(from, to);
		assert.equal(statSync(join(to, 'vite/bin/vite.js')).ino, statSync(join(from, 'vite/bin/vite.js')).ino, 'it takes no room');
		assert.equal(readlinkSync(join(to, '.bin/vite')), '../vite/bin/vite.js');
		assert.equal(existsSync(join(to, '.vite')), false);
		writeFileSync(join(to, '.package-lock.json'), 'one package more');
		assert.equal(readFileSync(join(from, '.package-lock.json'), 'utf8'), 'what npm did', 'npm changes its list in place');
		rmSync(to, { recursive: true });
		assert.equal(readFileSync(join(from, 'vite/bin/vite.js'), 'utf8'), 'vite');
	} finally { rmSync(top, { recursive: true, force: true }); }
});
