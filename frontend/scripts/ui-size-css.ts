/**
 * Lengths that mean "a share of the window" (100dvh, 90vw …) go through the variables of
 * styles/ui-size.css. While a browser tab is grown with CSS zoom they would grow as well, and a page
 * of "the whole window" would hang off the bottom of the screen.
 */
const SHARE = /(?<![\w.#-])(-?\d*\.?\d+)([dsl]?v[hw])\b/g;
/** Quoted text and addresses keep their words. */
const KEPT = /("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|url\([^)]*\))/;

export function windowShares(value: string): string {
	return value.split(KEPT)
		.map((part, index) => (index % 2 ? part : part.replace(SHARE, (_all, amount, unit) => `calc(${amount} * var(--ui-${unit}))`)))
		.join('');
}

/** A PostCSS plugin, so that it also sees the files that styles.css imports. */
export const uiSizeCss = {
	postcssPlugin: 'wabi-ui-size',
	Declaration(rule: { prop: string; value: string }) {
		if (rule.prop.startsWith('--ui-')) return;
		const value = windowShares(rule.value);
		if (value !== rule.value) rule.value = value;
	}
};
