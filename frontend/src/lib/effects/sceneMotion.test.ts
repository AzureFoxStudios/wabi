import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { LOOKS } from '../theme/looks';
import type { LookCharacter } from '../theme/themeTypes';
import { coverPage, frameGap, SOFTWARE_IDLE_FRAME_MS, watchPresence } from './presence';
import { SCENE_MOTION, sceneFragment } from './sceneMotion';
import { readPlacement, watchPace } from './sceneRenderer';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

describe('the picture behind a look moves', () => {
	test('every look has a motion, except the two whose moving background is the picture', () => {
		const still = (Object.keys(LOOKS) as LookCharacter[]).filter((id) => !SCENE_MOTION[id]);
		expect([...still].sort()).toEqual(['matrix', 'pixel']);
	});

	test('each motion depends on time and sets the color to show', () => {
		for (const [id, motion] of Object.entries(SCENE_MOTION)) {
			expect(`${id} ${/\bt\b/.test(motion)} ${/\bc\s*(\*|\+)?=/.test(motion)}`).toBe(`${id} true true`);
			expect(sceneFragment(motion).split('{').length, id).toBe(sceneFragment(motion).split('}').length);
		}
	});

	test('it stays within the tones text contrast is checked against, and starts from the still picture', () => {
		const shader = sceneFragment('');
		expect(shader).toContain('c = mix(o, clamp(c, 0., 1.), u_ease);');
		expect(shader).toContain('if (l > high)');
	});

	test('it lies where the stylesheet put the still picture', () => {
		expect(readPlacement({ backgroundImage: 'url("/art/forest.webp")', backgroundSize: 'cover', backgroundPosition: '50% 100%' })).toEqual({ url: '/art/forest.webp', tile: 0, x: 0.5, y: 1 });
		expect(readPlacement({ backgroundImage: 'url("/art/khaoma.webp")', backgroundSize: '210px', backgroundPosition: '0px 0px' })).toEqual({ url: '/art/khaoma.webp', tile: 210, x: 0, y: 0 });
		// A person's own photo or a plain color is not a look's picture.
		expect(readPlacement({ backgroundImage: 'none', backgroundSize: 'auto', backgroundPosition: '0% 0%' })).toBeNull();
		expect(readPlacement({ backgroundImage: 'linear-gradient(red, blue)', backgroundSize: 'auto', backgroundPosition: '0% 0%' })).toBeNull();
	});

	test('a machine that cannot keep up gets the still picture back, one hiccup does not', () => {
		const run = (gaps: number[]) => { const slow = watchPace(); let now = 1000; return gaps.some((gap) => slow((now += gap))); };
		expect(run(Array(600).fill(16))).toBe(false);
		expect(run([...Array(200).fill(16), ...Array(30).fill(100), ...Array(600).fill(16)])).toBe(false);
		expect(run(Array(80).fill(100))).toBe(true);
		// Coming back after an hour in a hidden tab is not slowness.
		expect(run([...Array(100).fill(16), 3_600_000, ...Array(100).fill(16)])).toBe(false);
	});
});

describe('what is on screen keeps moving', () => {
	const saved = { window: globalThis.window, document: globalThis.document };
	let page: EventTarget & { hidden: boolean };
	let timers: Map<number, () => void>;
	beforeEach(() => {
		page = Object.assign(new EventTarget(), { hidden: false, documentElement: { toggleAttribute: () => true } });
		timers = new Map();
		let next = 1;
		const win = Object.assign(new EventTarget(), { setTimeout: (run: () => void) => { timers.set(next, run); return next++; }, clearTimeout: (id: number) => timers.delete(id) });
		Object.assign(globalThis, { window: win, document: page });
	});
	afterEach(() => { Object.assign(globalThis, saved); });

	test('nobody touching the page does not stop it; hiding the page does', () => {
		const told: boolean[] = [];
		const presence = watchPresence((visible) => told.push(visible));
		expect(presence.idle).toBe(false);
		for (const run of [...timers.values()]) run();
		expect(presence.idle).toBe(true);
		expect(told).toEqual([true]);
		page.hidden = true; page.dispatchEvent(new Event('visibilitychange'));
		page.hidden = false; page.dispatchEvent(new Event('visibilitychange'));
		expect(told).toEqual([true, false, true]);
		window.dispatchEvent(new Event('pointermove'));
		expect(presence.idle).toBe(false);
		presence.stop();
		page.hidden = true; page.dispatchEvent(new Event('visibilitychange'));
		expect(told).toHaveLength(3);
	});

	test('it stands still while Discord’s page lies over it', () => {
		const told: boolean[] = [];
		const presence = watchPresence((visible) => told.push(visible));
		coverPage(true);
		coverPage(true);
		coverPage(false);
		presence.stop();
		coverPage(true);
		coverPage(false);
		expect(told).toEqual([true, false, true]);
	});

	test('only a machine without a graphics card slows down while nobody touches the page', () => {
		expect(frameGap(40, true, true)).toBe(40);
		expect(frameGap(40, false, false)).toBe(40);
		expect(frameGap(40, true, false)).toBe(SOFTWARE_IDLE_FRAME_MS);
	});

	test('the ambient background has no timer of its own that stops it', () => {
		const source = read('./AmbientBackground.svelte');
		expect(source).toContain('watchPresence(');
		expect(source).not.toMatch(/setTimeout|pausedForIdle|IDLE_PAUSE/);
	});

	test('less motion, or no background at all, leaves the picture still', () => {
		const scene = read('./LookScene.svelte');
		for (const word of ['look.still', 'systemReduced', 'accessibilityReducedMotion']) expect(scene).toContain(word);
	});
});
