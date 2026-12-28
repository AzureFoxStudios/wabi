import { expect, test } from 'bun:test';
import { get } from 'svelte/store';
import { newsChoice, readChoice } from './choice';
import type { Change } from './news';
import { gap, speed, WAITING_MAX } from './pace';
import { createPlayer, firstTime } from './play';
import { Scene } from './scene';
import { hz, notes } from './sound';

test('written and with sound, until somebody chooses otherwise', () => {
	expect(get(newsChoice)).toEqual({ style: 'write', sound: true });
	expect(readChoice('{"style":"flip","sound":false}')).toEqual({ style: 'flip', sound: false });
	for (const broken of [null, '', 'no', '"flip"', 'null', '{"style":"fade"}']) expect(readChoice(broken)).toEqual({ style: 'write', sound: true });
});

const change = (token: string, what: Change['what'], before: unknown = null) => ({ token, what, before }) as Change;
const soon = () => new Promise((done) => setTimeout(done, 5));

test('ten edits in a row are one more thing to play, and nothing plays twice', async () => {
	const played: [string, unknown, boolean][] = [];
	let release = () => {};
	const player = createPlayer(async (_scene, { what, before }, quick) => {
		played.push([what.join('+'), before, quick]);
		await new Promise<void>((done) => { release = done; });
	});
	player.play(change('a', ['new']));
	for (let turn = 0; turn < 10; turn++) player.play(change(`e${turn}`, ['edit'], `was ${turn}`));
	player.play(change('s', ['solved'], 'last'));
	player.play(change('a', ['new']));
	release(); await soon(); release(); await soon();
	expect(played).toEqual([['new', null, false], ['edit+solved', 'was 0', true]]);
	expect(firstTime('a')).toBe(false);

	player.play(change('b', ['edit']));
	player.play(change('c', ['edit']));
	player.stop(); release(); await soon();
	expect(played.length).toBe(3);
});

test('a scene that is cut short lets go of everything at once', async () => {
	const scene = new Scene();
	let undone = 0;
	const node = { append() {}, remove() { undone++; } } as unknown as Element;
	scene.add(node, node);
	const waited = scene.wait(60_000);
	scene.end(); scene.end();
	await waited;
	expect(undone).toBe(1);
	await scene.wait(60_000);
	scene.add(node, node);
	expect(undone).toBe(1);
});

test('three pictures come at the normal speed, a crowd is through in seconds', () => {
	expect([0, 1, 2].map(speed)).toEqual([1, 1, 1]);
	expect(speed(3)).toBeLessThan(1);
	expect(speed(500)).toBe(0.38);
	let time = 0;
	for (let n = 0; n < WAITING_MAX; n++) time += gap(n, WAITING_MAX - n);
	expect(time).toBeLessThan(3500);
});

test('the notes climb and never get shrill or loud', () => {
	expect([0, 1, 2, 3, 4, 5, 6, 7].map((step) => Math.round(hz(step)))).toEqual([262, 294, 330, 349, 392, 440, 494, 523]);
	for (let n = 0; n < 200; n++) {
		const chord = notes(n);
		expect(chord.reduce((sum, note) => sum + note.share, 0)).toBeCloseTo(1, 1);
		for (const { step } of chord) expect(hz(step)).toBeLessThan(2100);
		if (n) expect(chord.some(({ step }) => notes(n - 1).some((before) => before.step === step - 1))).toBe(true);
	}
});
