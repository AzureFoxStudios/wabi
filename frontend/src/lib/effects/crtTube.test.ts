import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { compile } from 'svelte/compiler';
import { get } from 'svelte/store';
import { MAX_BEND, TUBE_OFF, bendPixels, bendsIn, clampStrength, glass, keepUp, rimPath, slipPixels, tubeAt, tubeLevel, usualFrame } from './crtTube';

const source = readFileSync(new URL('./CRTPostProcess.svelte', import.meta.url), 'utf8');

describe('the slider reaches the screen', () => {
	// From 2026-09-15 until this test the strength was worked out by `$: strength = storedDistortion() ?? local`. Svelte
	// does not look inside the function, so the slider moved, the number was saved and the screen never changed.
	test('the strength follows the theme store itself', () => {
		expect(source).toMatch(/const stored = \$derived\(\$themeStore\.themeAmbient\?\.state\?\.crtDistortion\)/);
		expect(source).toMatch(/const strength = \$derived\([^;]*\bstored\b/);
		expect(source).not.toMatch(/^\s*\$:/m);
	});

	test('it is compiled in the mode that follows what a function reads', () => {
		const { js } = compile(source, { generate: 'client', filename: 'CRTPostProcess.svelte' });
		expect(js.code).not.toContain('legacy_pre_effect');
		expect(js.code).toContain('$.derived(');
	});

	test('the filter on the page is the one that is drawn', () => {
		expect(source).toContain("url(#wabi-crt-tube)");
		expect(source).toContain('id="wabi-crt-tube"');
		expect(source).toMatch(/document\.body\.style\.filter = filtered\s*\? `url\(#wabi-crt-tube\) /);
		// Color assist puts a filter on the same element: both are in the one line that counts.
		expect(source).toMatch(/document\.body\.style\.filter = filtered\s*\? `[^`]+ var\(--w-color-assist,\)`/);
		expect(readFileSync(new URL('../../styles/base.css', import.meta.url), 'utf8')).toMatch(/\[data-color-assist='true'\] body \{\s*filter: var\(--w-color-assist\);/);
	});

	// WebKitGTK draws the filter once, without a picture that is still loading.
	test('the page and the rim are bent only once the picture is loaded', () => {
		expect(source).toMatch(/bendMapLoaded\(\)\.then/);
		expect(source).toContain('const bent = $derived(bends && ready)');
		expect(source).toContain('const filtered = $derived(BENDS_HERE ? bent : parts || slips)');
		expect(source).toContain('rimPath(width, height, bent ? wide : ');
	});

	// 10 frames a second on a fast graphics card: Firefox bends on the processor.
	test('Firefox gets a filter without the two parts it cannot do on the graphics card', () => {
		expect(bendsIn('Mozilla/5.0 (X11; Linux x86_64; rv:162.0) Gecko/20100101 Firefox/162.0')).toBe(false);
		expect(bendsIn('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36')).toBe(true);
		expect(bendsIn('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/140.0 Mobile/15E148 Safari/605.1.15')).toBe(true);
		const flat = source.slice(source.indexOf('{:else if filtered}'), source.indexOf('class="crt-rim__edge"'));
		expect(flat).toContain('<feOffset');
		expect(flat).not.toMatch(/feImage|feDisplacementMap|feTurbulence/);
	});

	test('both ways to ask for less motion count', () => {
		expect(source).toMatch(/const moves = \$derived\(!systemReduced && !\$accessibilityReducedMotion\b/);
	});
});

describe('what a strength looks like', () => {
	test('anything odd in a saved theme is off or full, never broken', () => {
		expect([undefined, null, 'x', NaN, -1, 0.4, '0.4', 7].map(clampStrength)).toEqual([0, 0, 0, 0, 0, 0.4, 0.4, 1]);
		expect(clampStrength(0) > TUBE_OFF).toBe(false);
	});

	test('more is more, and the last word of each part comes at its own time', () => {
		const steps = [0.05, 0.3, 0.6, 0.8, 1].map(tubeAt);
		for (const key of ['bend', 'fringe', 'slip', 'lines', 'shade', 'roll', 'flicker'] as const) {
			const values = steps.map((step) => step[key]);
			expect(values).toEqual([...values].sort((a, b) => a - b));
		}
		expect(tubeAt(0.42)).toMatchObject({ fringe: 0 });
		expect(tubeAt(0.6)).toMatchObject({ slip: 0 });
		expect(tubeAt(0.8).slip).toBeGreaterThan(0);
	});

	test('a corner button is still under the pointer at full strength', () => {
		const full = tubeAt(1);
		expect(full.bend).toBe(MAX_BEND);
		// The smallest corner buttons are 28px: what is seen has to stay less than half of that away, for every color.
		expect(full.bend * (1 + full.fringe)).toBeLessThan(14);
	});
});

describe('the picture the filter reads', () => {
	const at = (pixels: Uint8ClampedArray, size: number, i: number, j: number) => [...pixels.slice((j * size + i) * 4, (j * size + i) * 4 + 4)];

	test('the middle stays, the corners look outward', () => {
		const size = 65;
		const pixels = bendPixels(size);
		for (const [i, j] of [[32, 32], [0, 32], [64, 32], [32, 0], [32, 64]]) {
			const [r, g, , a] = at(pixels, size, i, j);
			expect(Math.abs(r - 127.5)).toBeLessThanOrEqual(1);
			expect(Math.abs(g - 127.5)).toBeLessThanOrEqual(1);
			expect(a).toBe(255);
		}
		const [r, g] = at(pixels, size, 0, 0);
		expect(r).toBeLessThan(8);
		expect(g).toBeLessThan(8);
		const [r2, g2] = at(pixels, size, 64, 64);
		expect(r2).toBeGreaterThan(247);
		expect(g2).toBeGreaterThan(247);
	});

	test('the slipping band fades out at both ends', () => {
		const pixels = slipPixels(64, 1);
		expect(pixels[3]).toBeLessThan(3);
		expect(pixels[63 * 4 + 3]).toBeLessThan(3);
		expect(pixels[32 * 4 + 3]).toBeGreaterThan(250);
		expect(Math.max(...slipPixels(64, 0).filter((_, i) => i % 4 === 3))).toBe(0);
	});

	test('the rim is cut to the same bend', () => {
		expect(glass(1, 1)).toEqual([1, 1]);
		const inner = rimPath(1000, 600, 14, 40).split('ZM')[1].replace('Z', '').split('L').map((point) => point.split(' ').map(Number));
		const left = Math.min(...inner.map(([x]) => x));
		const top = Math.min(...inner.map(([, y]) => y));
		expect(left).toBeGreaterThanOrEqual(1);
		expect(left).toBeLessThan(3);
		expect(top).toBeGreaterThanOrEqual(1);
		expect(top).toBeLessThan(3);
		// Nothing of the picture reaches the corner itself.
		expect(Math.min(...inner.map(([x, y]) => Math.hypot(x, y)))).toBeGreaterThan(14 * Math.SQRT2);
		expect(rimPath(0, 0, 14, 40)).toBe('');
	});
});

describe('a computer that cannot keep up', () => {
	/** Runs `keepUp` where a frame takes `cost(level, second)` ms, and gives the levels it went through. */
	async function live(cost: (level: number, second: number) => number, look = { slips: true, parts: true }) {
		const saved = globalThis.requestAnimationFrame;
		let step: FrameRequestCallback | undefined;
		globalThis.requestAnimationFrame = (callback) => ((step = callback), 1);
		const levels: number[] = [];
		tubeLevel.set(3);
		const stop = tubeLevel.subscribe((level) => levels.push(level));
		try {
			let done = false;
			void keepUp(() => look, new AbortController().signal).then(() => (done = true));
			let now = 1000;
			for (let i = 0; i < 5000 && !done; i++) {
				const next = step;
				step = undefined;
				next?.((now += cost(get(tubeLevel), now / 1000)));
				for (let j = 0; j < 5; j++) await Promise.resolve();
			}
			return { levels, done, seconds: Math.round(now / 1000 - 1) };
		} finally {
			stop();
			tubeLevel.set(3);
			globalThis.requestAnimationFrame = saved;
		}
	}

	test('one long frame is not a slow computer', () => {
		expect(usualFrame([16, 17, 16, 900, 17])).toBe(17);
		expect(usualFrame([])).toBe(0);
	});

	test('a good second ends the watch', async () => {
		expect(await live(() => 16)).toEqual({ levels: [3], done: true, seconds: 2 });
		// Fast until the change is there, slow from then on.
		expect((await live((level, second) => (level > 0 && second > 1.4 ? 230 : 16))).levels).toEqual([3, 2, 1, 0]);
		expect(await live((_, second) => (second < 3.5 ? 200 : 16))).toMatchObject({ levels: [3], done: true });
	});

	test('it does without the band first, then the colors, and the bend last', async () => {
		expect((await live((level) => (level > 2 ? 90 : 30))).levels).toEqual([3, 2]);
		expect((await live((level) => (level > 1 ? 90 : 30))).levels).toEqual([3, 2, 1]);
		expect((await live((level) => (level > 0 ? 230 : 16))).levels).toEqual([3, 2, 1, 0]);
		expect((await live((level) => (level > 0 ? 230 : 16), { slips: false, parts: false })).levels).toEqual([3, 0]);
	});

	test('when something else is busy, everything comes back', async () => {
		expect((await live(() => 90)).levels).toEqual([3, 2, 1, 0, 3]);
	});

	test('a crawl is over soon', async () => {
		expect((await live((level) => (level > 0 ? 230 : 16))).seconds).toBeLessThan(11);
	});
});
