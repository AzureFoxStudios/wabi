import { describe, expect, test } from 'bun:test';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { applyLook, BASE_SERIF, isLook, LOOKS, PIXEL_SERIF } from './looks';
import { lookAssets } from '../../../scripts/on-demand-assets.mjs';
import { LOOK_PALETTES } from './lookPalettes';
import { characterFor, contrastRatio, deriveRoles, isLightTheme, mixHex, toHex } from './roles';
import { THEMES } from './themes';
import type { LookCharacter, Theme } from './themeTypes';

const file = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const read = (path: string) => readFileSync(file(path), 'utf8');
const ids = Object.keys(LOOKS) as LookCharacter[];
/** The themes without scenery: the default, which must cost a first visit nothing, and the plain one. */
const PLAIN = ['high-contrast', 'wabi-ink'];
const newer = LOOK_PALETTES.map((palette) => palette.id);
/** A look is named after its theme, except Joker's, which wears the older 'pixel' character. */
const themeOf = (id: LookCharacter) => THEMES[id === 'pixel' ? 'joker' : id];
const looks = ids.map((id) => [id, themeOf(id)] as const);
const characterCss = read('../../styles/character.css');

/** The few things applyLook touches on <html>, so the test needs no DOM. */
function fakeRoot() {
	const attributes = new Map<string, string>(), properties = new Map<string, string>();
	const root = {
		setAttribute: (name: string, value: string) => attributes.set(name, value),
		removeAttribute: (name: string) => attributes.delete(name),
		style: { setProperty: (name: string, value: string) => properties.set(name, value), removeProperty: (name: string) => properties.delete(name) }
	};
	return { root: root as unknown as HTMLElement, attributes, properties };
}

describe('every look is wired all the way through', () => {
	test('a look and its character are one id', () => {
		expect(looks.map(([, theme]) => theme.id).sort()).toEqual(Object.keys(THEMES).filter((id) => !PLAIN.includes(id)).sort());
		for (const [id, theme] of looks) {
			expect(characterFor(theme)).toBe(id);
			expect(theme.look, id).toBeDefined();
		}
	});

	test.each(ids)('%s has its corners, sheet, title face, picture and preview', (id) => {
		expect(characterCss).toContain(`:root[data-char='${id}'] {`);
		const sheet = read(`../../styles/looks/${id}.css`);
		expect(sheet).toContain(`--w-serif: ${LOOKS[id].serif};`);
		// Daylight and Midnight Violet keep the app's own serif, and Joker's face ships with the app.
		const faces = read('../../styles/looks/faces.css') + (LOOKS[id].serif === PIXEL_SERIF ? read('../../styles/fonts.css') : '');
		const face = LOOKS[id].serif.split(',')[0].replaceAll("'", '');
		if (LOOKS[id].serif !== BASE_SERIF) expect(faces.includes(`font-family: '${face}';`) || faces.includes(`/${face.toLowerCase().replaceAll(' ', '-')}/`), face).toBe(true);
		const picker = read('../../styles/components/settings-appearance.css');
		for (const [css, base] of [[sheet, '../../styles/looks/'], [picker, '../../styles/components/']]) {
			for (const [, url] of css.matchAll(/url\('([^']+)'\)/g)) expect(existsSync(file(base + url)), `${id}: ${url}`).toBe(true);
		}
		expect(sheet).toContain(`./art/${id}.webp`);
		expect(picker).toContain(`../looks/art/${id}-thumb.webp`);
	});

	test('a moving background named by a look is a registered effect', () => {
		const registered = new Map(readdirSync(file('../effects/built-in')).flatMap((name) => {
			const found = /^export class (\w+Effect) [^]*?^\tid = '([^']+)'/m.exec(read(`../effects/built-in/${name}`));
			return found ? [[found[2], found[1]] as const] : [];
		}));
		const index = read('../effects/built-in/index.ts');
		for (const [id, theme] of looks) {
			const effect = theme.ambient?.effect;
			if (!effect || effect === 'none') continue;
			expect(registered.has(effect), `${id}: ${effect}`).toBe(true);
			expect(index).toContain(`import { ${registered.get(effect)} }`);
		}
	});

	test('a picture stays small enough to fetch on a phone', () => {
		const art = file('../../styles/looks/art/');
		for (const name of readdirSync(art)) expect(statSync(art + name).size, name).toBeLessThan(name.includes('-thumb') || name.endsWith('.svg') ? 30_000 : 260_000);
	});
});

/** The brightest thing a moving background draws in marks as big as a letter, and how solid it is there. */
const MOTION: Partial<Record<LookCharacter, [string, number][]>> = {
	matrix: [['#eafff0', 1]],
	warp: [['#6bd4ff', 0.75]],
	spire: [['#dfe6ff', 0.62]],
	longcat: [['#ff7ac6', 0.6], ['#7af0ff', 0.6]]
};

describe('words stay readable over the scenery', () => {
	// Columns are see-through, so the darkest and the lightest tone of the picture both count.
	test.each(ids)('%s: text, quiet text and accent keep 4.5:1 on the sidebar and the stage', (id) => {
		const theme = themeOf(id), roles = deriveRoles(theme), { side, stage, scene } = theme.look!;
		expect(scene).toHaveLength(2);
		const tones = [...scene, ...(MOTION[id] ?? []).map(([color, solid]) => mixHex(scene[1], color, solid))];
		for (const [surface, share] of [['--w-bg2', side], ['--w-bg', stage]] as const) {
			for (const tone of tones) {
				const behind = mixHex(tone, toHex(roles[surface])!, share);
				for (const word of ['--w-text', '--w-mute', '--w-faint', '--w-accent']) {
					const ratio = contrastRatio(toHex(roles[word])!, behind);
					if (ratio < 4.5) throw new Error(`${id}: ${word} on ${surface} over ${tone} is ${ratio.toFixed(2)}:1`);
				}
			}
		}
	});
});

describe('the page wears a look only while one is chosen', () => {
	test('a look hands its numbers to the stylesheet and takes them back', () => {
		const { root, attributes, properties } = fakeRoot();
		applyLook(THEMES.aero, root);
		expect(attributes.get('data-look')).toBe('aero');
		expect(properties.get('--k-side')).toBe(`${Math.round(THEMES.aero.look!.side * 100)}%`);
		expect(properties.get('--k-6')).toBe(THEMES.aero.look!.paints[5]);
		// A look with fewer paints must not keep the last one's.
		applyLook(THEMES.khaoma, root);
		expect(properties.has('--k-6')).toBe(false);
		applyLook(THEMES['wabi-ink'], root);
		expect(attributes.size).toBe(0);
		expect(properties.size).toBe(0);
	});

	test('Wabi Ink and High Contrast are not looks', () => {
		for (const theme of PLAIN.map((id): Theme => THEMES[id])) {
			expect(isLook(characterFor(theme)), theme.id).toBe(false);
			expect(theme.look, theme.id).toBeUndefined();
		}
	});

	test("Wabi Ink's paper and brush stroke are small enough to travel inside the stylesheet", () => {
		const css = read('../../styles/ink.css');
		const drawings = [...css.matchAll(/url\('([^']+)'\)/g)].map((match) => match[1]);
		expect(drawings.length).toBeGreaterThan(0);
		// Vite writes files under 4 kB into the CSS; above that each would be a request on the first visit.
		for (const url of drawings) expect(statSync(file('../../styles/' + url)).size, url).toBeLessThan(4096);
		for (const [, selector] of css.replace(/\/\*[^]*?\*\//g, '').matchAll(/(?:^|[{}])\s*([^{}@]+?)\s*\{/g)) expect(selector.startsWith(":root[data-theme='wabi-ink']"), selector).toBe(true); // never a custom theme
	});

	test('nobody downloads a look, its faces or its pictures before choosing one', () => {
		const source = read('./looks.ts');
		expect(source).not.toMatch(/^import '[^']+\.css'/m);
		const everyone = readdirSync(file('../../styles')).filter((name) => name.endsWith('.css'));
		expect(everyone).toContain('character.css');
		for (const name of everyone) expect(read(`../../styles/${name}`), name).not.toMatch(/(?:url\(|@import)[^;]*looks\//);
	});

	test('the build keeps pictures and faces out of the offline store, and stops when it cannot find one', () => {
		const built = (name: string) => `/_app/immutable/assets/${name.replace(/(\.\w+)$/, '.AbCd1234$1')}`;
		const pictures = readdirSync(file('../../styles/looks/art')).filter((name) => name.endsWith('.webp'));
		const faces = [...read('../../styles/looks/faces.css').matchAll(/([^/']+\.woff2)'/g)].map((match) => match[1]);
		const files = [...pictures, ...faces, 'aero.css', 'noto-sans-thai-thai-400-normal.woff2'].map(built);
		const kept = lookAssets(files);
		expect([...kept].sort()).toEqual([...pictures, ...faces].map(built).sort());
		expect(() => lookAssets(files.slice(1))).toThrow('is not in the build');
	});

	test('a light look boots on light paper and gets the dark mark at sign-in', () => {
		const boot = new RegExp(/\/(\^\([^/]+\)\$)\/\.test\(saved\.theme_id/.exec(read('../../app.html'))![1]);
		for (const theme of Object.values(THEMES)) expect(boot.test(theme.id), theme.id).toBe(isLightTheme(theme));
		expect(read('../../styles/login-skin.css')).toContain("html[data-mode='light'] .login-container .login-logo-invert");
	});

	test('every rule of a look hangs off its own mark, and none overrules a chosen panel color', () => {
		for (const name of [...ids, 'material']) {
			const css = read(`../../styles/looks/${name}.css`).replace(/\/\*[^]*?\*\//g, '');
			expect(css, name).not.toContain('!important');
			const mark = name === 'material' ? ':root[data-look]' : `:root[data-char='${name}']`;
			for (const [, selector] of css.matchAll(/(?:^|[{}])\s*([^{}@]+?)\s*\{/g)) {
				if (/^(from|to|\d+%)/.test(selector)) continue;
				expect(selector.startsWith(mark), `${name}: ${selector}`).toBe(true);
			}
		}
	});
});
