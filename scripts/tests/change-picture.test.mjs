import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { MARGIN, SMALLEST, arrange, cutOut } from '../../frontend/scripts/pictures/camera.mjs';
import { git, rustState } from '../../frontend/scripts/pictures/server-program.mjs';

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
