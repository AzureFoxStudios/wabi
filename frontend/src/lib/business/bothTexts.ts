/** Two texts of one day. One that says all of the other is enough, otherwise both stay: the saved one first. */
export function bothTexts(saved: string, mine: string): string {
	const [one, two] = [saved.trim(), mine.trim()];
	if (one.includes(two)) return saved;
	return two.includes(one) ? mine : `${one}\n\n${two}`;
}

/** Which lines of `base` stay in `text`, and what was written before each of them (the last one: at the end). */
function changesTo(base: string[], text: string[]): { kept: boolean[]; written: string[][] } {
	const most = Array.from({ length: base.length + 1 }, () => new Uint32Array(text.length + 1));
	for (let i = base.length - 1; i >= 0; i--) for (let j = text.length - 1; j >= 0; j--) {
		most[i][j] = base[i] === text[j] ? most[i + 1][j + 1] + 1 : Math.max(most[i + 1][j], most[i][j + 1]);
	}
	const kept = base.map(() => false), written: string[][] = Array.from({ length: base.length + 1 }, () => []);
	for (let i = 0, j = 0, at = 0; i < base.length || j < text.length;) {
		if (i < base.length && j < text.length && base[i] === text[j]) { kept[i] = true; at = ++i; j++; }
		else if (j < text.length && (i === base.length || most[i][j + 1] >= most[i + 1][j])) written[at].push(text[j++]);
		else i++;
	}
	return { kept, written };
}
const MOST_LINES = 2000, ITEM = /^\s*([-*+]|\d+[.)])\s/;
const inside = (part: string[], all: string[]): boolean => `\n${all.join('\n')}\n`.includes(`\n${part.join('\n')}\n`);

/**
 * One text that two windows changed, each from `base`. What either wrote is there, what either took out is
 * not, and what both left alone is there once. Where both wrote at one place, the saved one comes first.
 */
export function mergeText(base: string, saved: string, mine: string): string {
	if (saved === base || saved === mine) return mine;
	if (mine === base) return saved;
	const [from, one, two] = [base, saved, mine].map((text) => (text ? text.split('\n') : []));
	if (Math.max(from.length, one.length, two.length) > MOST_LINES) return bothTexts(saved, mine);
	const a = changesTo(from, one), b = changesTo(from, two);
	const out: string[] = [];
	for (let at = 0; at <= from.length; at++) {
		const [x, y] = [a.written[at], b.written[at]];
		if (!y.length || (x.length && inside(y, x))) out.push(...x);
		else if (!x.length || inside(x, y)) out.push(...y);
		// Items of a list stay one list. Anything else gets an empty line between.
		else out.push(...x, ...(!x.at(-1)?.trim() || !y[0].trim() || (ITEM.test(x.at(-1)!) && ITEM.test(y[0])) ? [] : ['']), ...y);
		if (at < from.length && a.kept[at] && b.kept[at]) out.push(from[at]);
	}
	return out.join('\n');
}

/** Two lists of one thing, like tags or pictures. With the one both began with (`base`), what either took out stays out. */
export function bothLists<T>(saved: T[], mine: T[], base: T[] = [], nameOf: (one: T) => unknown = (one) => one): T[] {
	const has = (list: T[], one: T) => list.some((other) => nameOf(other) === nameOf(one));
	return [...saved.filter((one) => has(mine, one) || !has(base, one)), ...mine.filter((one) => !has(saved, one) && !has(base, one))];
}
