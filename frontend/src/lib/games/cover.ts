/**
 * A drawn cover for a game. Steam's own pictures would come from Steam's servers, which would then see
 * every visitor of every profile. So a cover is made here from the game's key: the same game has the same
 * cover for everybody, and looking at it asks nobody anything.
 */
const PATTERNS = [
	'repeating-linear-gradient(135deg, rgb(255 255 255 / 0.1) 0 6px, transparent 6px 18px)',
	'radial-gradient(circle at 50% 118%, transparent 0 30%, rgb(255 255 255 / 0.13) 30.5% 38%, transparent 38.5% 48%, rgb(255 255 255 / 0.1) 48.5% 58%, transparent 58.5% 70%, rgb(255 255 255 / 0.07) 70.5% 82%, transparent 82.5%)',
	'radial-gradient(rgb(255 255 255 / 0.18) 22%, transparent 25%) 0 0 / 16px 16px',
	'repeating-conic-gradient(from 6deg at 78% 12%, rgb(255 255 255 / 0.11) 0 9deg, transparent 9deg 20deg)',
	'linear-gradient(rgb(255 255 255 / 0.12) 1px, transparent 1px) 0 0 / 100% 14px, linear-gradient(90deg, rgb(255 255 255 / 0.12) 1px, transparent 1px) 0 0 / 14px 100%',
	'linear-gradient(118deg, transparent 0 46%, rgb(255 255 255 / 0.16) 46.4% 54%, transparent 54.4% 62%, rgb(255 255 255 / 0.1) 62.4% 66%, transparent 66.4%)'
];

function hash(text: string): number {
	let value = 2166136261;
	for (const character of text) value = Math.imul(value ^ character.codePointAt(0)!, 16777619);
	// Keys often differ in one digit only; this spreads that over the whole number.
	value = Math.imul(value ^ (value >>> 16), 0x85ebca6b);
	value = Math.imul(value ^ (value >>> 13), 0xc2b2ae35);
	return (value ^ (value >>> 16)) >>> 0;
}

/** Ink of a cover. The covers are dark on every theme, so their words are light on every theme. */
export const COVER_INK = '--pp-cover-ink:#fff;--pp-cover-deep:#16181d';

/** CSS background. It is always dark, so white words read on it whatever the theme. */
export function gameCover(key: string): string {
	const value = hash(key), hue = value % 360, turn = 30 + ((value >>> 9) % 60);
	return `${PATTERNS[(value >>> 16) % PATTERNS.length]}, linear-gradient(160deg, oklch(0.5 0.15 ${hue}), oklch(0.27 0.1 ${(hue + turn) % 360}))`;
}
