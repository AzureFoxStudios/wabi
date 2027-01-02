import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import type { AmbientEffect } from './types';
import { LongcatEffect } from './built-in/longcat';
import { SynapseEffect } from './built-in/synapse';
import { SpireEffect } from './built-in/spire';
import { WarpEffect } from './built-in/warp';

const W = 1200, H = 800;
const before = Object.getOwnPropertyDescriptor(globalThis, 'window');
beforeAll(() => Object.defineProperty(globalThis, 'window', { configurable: true, value: { innerWidth: W, innerHeight: H, devicePixelRatio: 1 } }));
afterAll(() => (before ? Object.defineProperty(globalThis, 'window', before) : Reflect.deleteProperty(globalThis, 'window')));

/** Runs an effect on a context that only writes down what it is asked to draw. */
function run(effect: AmbientEffect, scenery: boolean, frames = 400) {
	const grounds: string[] = [], points: number[][] = [];
	const context: Record<string, unknown> = { globalCompositeOperation: 'source-over', globalAlpha: 1 };
	for (const name of ['clearRect', 'beginPath', 'stroke', 'fill', 'arc', 'ellipse', 'rect']) context[name] = () => {};
	context.moveTo = context.lineTo = (x: number, y: number) => points.push([x, y]);
	context.fillRect = (x: number, y: number, w: number, h: number) => {
		if (x <= 0 && y <= 0 && w >= W && h >= H) grounds.push(String(context.globalCompositeOperation));
	};
	effect.init({ getContext: () => context } as unknown as HTMLCanvasElement, effect.defaultConfig);
	for (let i = 0; i < frames; i++) effect.render(40, { ...effect.defaultConfig, scenery });
	effect.destroy();
	return { grounds, points };
}

describe('a moving background and the picture behind it', () => {
	for (const make of [() => new SpireEffect(), () => new WarpEffect(), () => new LongcatEffect()]) {
		const { id } = make();
		test(`${id} adds to a look's picture and never paints over it`, () => {
			expect(run(make(), true).grounds.filter((mode) => mode !== 'destination-in')).toEqual([]);
		});
		test(`${id} brings its own ground where there is no picture`, () => {
			expect(run(make(), false).grounds.some((mode) => mode !== 'destination-in')).toBe(true);
		});
	}

	test('the host says whether a picture is there', () => {
		expect(readFileSync(new URL('./AmbientBackground.svelte', import.meta.url), 'utf8')).toContain('scenery: Boolean(root.dataset.look)');
	});

	test('the long tail stays on the screen however long it runs', () => {
		const { points } = run(new LongcatEffect(), true, 5000);
		expect(points.length).toBeGreaterThan(1000);
		expect(points.every(([x, y]) => x >= 0 && x <= W && y >= 0 && y <= H)).toBe(true);
	});
});

test('the grid of Synapse fits the window on a dense screen', () => {
	// The host has made the canvas twice as fine and scales the drawing itself.
	const xs: number[] = [], note = (x: number) => void xs.push(x);
	const context = { canvas: { width: 2 * W, height: 2 * H }, clearRect() {}, beginPath() {}, stroke() {}, fill() {}, moveTo: note, lineTo: note, arc: note };
	const effect = new SynapseEffect();
	effect.init({ width: 2 * W, height: 2 * H, clientWidth: W, clientHeight: H, getContext: () => context } as unknown as HTMLCanvasElement, effect.defaultConfig);
	effect.render(16, effect.defaultConfig);
	effect.destroy();
	expect(Math.max(...xs)).toBeLessThan(W);
	expect(Math.max(...xs)).toBeGreaterThan(W / 2);
});
