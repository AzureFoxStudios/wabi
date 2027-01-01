import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { inkOf } from './inkLogo';

const SIDE = 32;
type Dot = [number, number, number, number];
const NOTHING: Dot = [0, 0, 0, 0];

/** A ring like the ensō, a third of the picture, drawn with `ink` on `ground`. */
function ring(ink: Dot | ((x: number, y: number) => Dot), ground: Dot = NOTHING, soft = true): number[] {
	const out: number[] = [];
	for (let y = 0; y < SIDE; y++) for (let x = 0; x < SIDE; x++) {
		const far = Math.hypot(x - 15.5, y - 15.5);
		const colour = typeof ink === 'function' ? ink(x, y) : ink;
		if (far > 9 && far < 14) out.push(...colour);
		else if (soft && far > 8 && far < 15 && ground[3] === 0) out.push(colour[0], colour[1], colour[2], 70);
		else out.push(...ground);
	}
	return out;
}

const cases: [string, number[], string][] = [
	['black ink on nothing', ring([0, 0, 0, 255]), 'black'],
	['nearly black ink', ring([30, 32, 35, 255]), 'black'],
	['white ink on nothing', ring([255, 255, 255, 255]), 'white'],
	['cream ink on nothing', ring([240, 236, 224, 255]), 'white'],
	['ink that is a little see-through', ring([0, 0, 0, 180]), 'black'],
	['black on white paper', ring([0, 0, 0, 255], [255, 255, 255, 255]), ''],
	['white on black paper', ring([255, 255, 255, 255], [0, 0, 0, 255]), ''],
	['a dark blue logo keeps its blue', ring([10, 26, 92, 255]), ''],
	['gold', ring([214, 173, 95, 255]), ''],
	['grey is seen on both', ring([128, 128, 128, 255]), ''],
	['black with a red part', ring((x) => x < 10 ? [200, 30, 30, 255] : [0, 0, 0, 255]), ''],
	['black and white at once', ring((x) => x < 16 ? [0, 0, 0, 255] : [255, 255, 255, 255]), ''],
	['a black square', Array.from({ length: SIDE * SIDE }, () => [0, 0, 0, 255]).flat(), ''],
	['nothing at all', Array.from({ length: SIDE * SIDE }, () => NOTHING).flat(), ''],
	['a handful of dots', Array.from({ length: SIDE * SIDE }, (_, at) => at < 5 ? [0, 0, 0, 255] : NOTHING).flat(), '']
];

/** The start screen can't load a file, so app.html holds the rule a second time. */
const html = readFileSync(new URL('../../app.html', import.meta.url), 'utf8');
const copied = html.match(/const inkOf = (\(pixels\) => \{[\s\S]*?\n\t{4}\});/)?.[1] ?? '';

describe('a logo nobody could see', () => {
	for (const [name, pixels, ink] of cases) test(name, () => expect(inkOf(pixels)).toBe(ink as ReturnType<typeof inkOf>));

	test('the start screen says the same', () => {
		expect(copied).not.toBe('');
		const there = new Function(`return ${copied}`)() as typeof inkOf;
		for (const [name, pixels, ink] of cases) expect([name, there(pixels)]).toEqual([name, ink as ReturnType<typeof inkOf>]);
	});

	test('the sheets turn black on a dark page and white on a light one, without the tile behind it', () => {
		const base = readFileSync(new URL('../../styles/base.css', import.meta.url), 'utf8');
		expect(base).toContain(":root:not([data-mode='light']) img[data-ink='black'],\n:root[data-mode='light'] img[data-ink='white'] {\n\tbackground: none;\n\tfilter: invert(1);");
		expect(html).toContain("html:not([data-boot-mode='light']) .wabi-boot-shell__logo[data-ink='black'],");
		expect(html).toContain("html[data-boot-mode='light'] .wabi-boot-shell__logo[data-ink='white'] {");
	});

	test('every place that draws the picture of a server looks at it', () => {
		const source = new URL('../../', import.meta.url).pathname;
		const drawn = /<img\b[^>]*?src=\{(?:server\.effectiveIconUrl|serverIdentityIconUrl|group\.serverIconUrl|serverIcon|face\.picture|customLogo|displayLogoUrl|resolveFrontendMetadataAssetUrl\(frontendAppMetadata\.iconUrl\)[^}]*)\}[\s\S]*?\/>/g;
		const found: string[] = [], blind: string[] = [];
		for (const file of readdirSync(source, { recursive: true }) as string[]) {
			if (!file.endsWith('.svelte')) continue;
			for (const [tag] of readFileSync(source + file, 'utf8').matchAll(drawn)) (tag.includes('use:inkLogo') ? found : blind).push(file);
		}
		expect(blind).toEqual([]);
		expect(new Set(found).size).toBe(10);
	});
});
