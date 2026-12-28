/**
 * Looks: themes that change more than color.
 *
 * Wabi Ink and High Contrast are a palette on the plain shell. A look is a palette plus its own title face, corners,
 * edges, material (glass, paper, cloth, neon) and scenery behind the panels. Its corners and shadows
 * live in styles/character.css like every other character; the rest lives in styles/looks/ and is
 * downloaded the first time someone uses a look. scripts/on-demand-assets.mjs keeps the pictures and faces
 * out of the offline store of everybody else.
 *
 * To add one: a LookCharacter in themeTypes.ts, a palette with `look` in lookPalettes.ts (or palettes.ts), an entry
 * here, a token block in character.css, and styles/looks/<id>.css.
 */
import type { LookCharacter, Theme, ThemeCharacter } from './themeTypes';

export interface LookFace {
	/** Title face, as character.css sets --w-serif for this look. */
	serif: string;
}

const THAI_FALLBACK = "'Noto Sans Thai', 'Zen Kaku Gothic New', sans-serif";
const THAI_SERIF_FALLBACK = "'Noto Serif Thai', 'Shippori Mincho', Georgia, serif";
/** The pixel character's title face (character.css `--w-serif` under data-char='pixel'). */
export const PIXEL_SERIF = "'Pixelify Sans', 'Courier New', monospace";
/** The base serif (typography.css :root). Previews restate it, so a pixel page still shows
 *  every other theme's "Aa" in Shippori. The preview draws only Latin, so no script variant. */
export const BASE_SERIF = "'Wabi Ellipsis', 'Shippori Mincho', 'Hiragino Mincho ProN', 'Yu Mincho', Georgia, serif";

export const LOOKS: Record<LookCharacter, LookFace> = {
	aero: { serif: `'Open Sans Variable', ${THAI_FALLBACK}` },
	grunge: { serif: `'Anton', ${THAI_FALLBACK}` },
	riso: { serif: `'Dela Gothic One', ${THAI_FALLBACK}` },
	krathong: { serif: `'Fahkwang', ${THAI_FALLBACK}` },
	khaoma: { serif: `'Mali', ${THAI_FALLBACK}` },
	nganwat: { serif: `'Pattaya', ${THAI_FALLBACK}` },
	// The themes that were here before looks. Daylight and Midnight Violet keep Wabi's own serif.
	light: { serif: BASE_SERIF },
	dark: { serif: BASE_SERIF },
	blue: { serif: `'Chakra Petch', ${THAI_FALLBACK}` },
	forest: { serif: `'Young Serif', ${THAI_SERIF_FALLBACK}` },
	ember: { serif: `'Zilla Slab', ${THAI_SERIF_FALLBACK}` },
	sakura: { serif: `'Kaisei Decol', ${THAI_SERIF_FALLBACK}` },
	space: { serif: `'Michroma', ${THAI_FALLBACK}` },
	spire: { serif: `'Cinzel', ${THAI_SERIF_FALLBACK}` },
	matrix: { serif: `'VT323', 'Noto Sans Thai', 'Courier New', monospace` },
	warp: { serif: `'Exo 2', ${THAI_FALLBACK}` },
	storm: { serif: `'Barlow Condensed', ${THAI_FALLBACK}` },
	synapse: { serif: `'Comfortaa', ${THAI_FALLBACK}` },
	longcat: { serif: `'Mochiy Pop One', ${THAI_FALLBACK}` },
	diamonds: { serif: `'Bodoni Moda', ${THAI_SERIF_FALLBACK}` },
	pixel: { serif: PIXEL_SERIF }
};

export function isLook(character: ThemeCharacter | string | undefined): character is LookCharacter {
	return character !== undefined && Object.hasOwn(LOOKS, character);
}

const SHEETS: Record<LookCharacter, () => Promise<unknown>> = {
	aero: () => import('../../styles/looks/aero.css'),
	grunge: () => import('../../styles/looks/grunge.css'),
	riso: () => import('../../styles/looks/riso.css'),
	krathong: () => import('../../styles/looks/krathong.css'),
	khaoma: () => import('../../styles/looks/khaoma.css'),
	nganwat: () => import('../../styles/looks/nganwat.css'),
	light: () => import('../../styles/looks/light.css'),
	dark: () => import('../../styles/looks/dark.css'),
	blue: () => import('../../styles/looks/blue.css'),
	forest: () => import('../../styles/looks/forest.css'),
	ember: () => import('../../styles/looks/ember.css'),
	sakura: () => import('../../styles/looks/sakura.css'),
	space: () => import('../../styles/looks/space.css'),
	spire: () => import('../../styles/looks/spire.css'),
	matrix: () => import('../../styles/looks/matrix.css'),
	warp: () => import('../../styles/looks/warp.css'),
	storm: () => import('../../styles/looks/storm.css'),
	synapse: () => import('../../styles/looks/synapse.css'),
	longcat: () => import('../../styles/looks/longcat.css'),
	diamonds: () => import('../../styles/looks/diamonds.css'),
	pixel: () => import('../../styles/looks/pixel.css')
};

/** The title faces of every look. The picker draws each look's name in its own face. */
export async function loadLookFaces(): Promise<void> {
	if (typeof window === 'undefined') return;
	await import('../../styles/looks/faces.css');
}

/**
 * Downloads a look's faces and material. The shared sheet goes first: a look's own rules have the same
 * weight and must come after it. A failed download leaves the palette and corners, which stand alone.
 */
export async function loadLook(character: ThemeCharacter | undefined): Promise<void> {
	if (typeof window === 'undefined' || !isLook(character)) return;
	try {
		await Promise.all([loadLookFaces(), import('../../styles/looks/material.css')]);
		await SHEETS[character]();
	} catch (error) {
		console.warn('[Theme] The material of this look could not be loaded:', error);
	}
}

const PAINTS = 6;

/** Marks the document as wearing a look (or not) and hands its stylesheet the palette's numbers. */
export function applyLook(theme: Theme, root: HTMLElement = document.documentElement): void {
	const look = isLook(theme.character) ? theme.look : undefined;
	if (!look) {
		root.removeAttribute('data-look');
		root.removeAttribute('data-scenery');
		for (const name of ['--k-side', '--k-stage']) root.style.removeProperty(name);
		for (let i = 1; i <= PAINTS; i++) root.style.removeProperty(`--k-${i}`);
		return;
	}
	root.setAttribute('data-look', theme.character as string);
	if (look.plain) root.setAttribute('data-scenery', 'plain');
	else root.removeAttribute('data-scenery');
	root.style.setProperty('--k-side', `${Math.round(look.side * 100)}%`);
	root.style.setProperty('--k-stage', `${Math.round(look.stage * 100)}%`);
	for (let i = 1; i <= PAINTS; i++) {
		const paint = look.paints[i - 1];
		if (paint) root.style.setProperty(`--k-${i}`, paint);
		else root.style.removeProperty(`--k-${i}`);
	}
	void loadLook(theme.character);
}
