/**
 * Somebody rewrites a text for ten minutes, and meanwhile somebody else types in it. A suggested wording is the
 * whole text, so what the others wrote has to be in it when it goes out.
 */

/** Lines `from` up to `to` of the old text became `lines`. */
interface Change { from: number; to: number; lines: string[] }

/** So much work is one comparison worth. Beyond it, everything between the first and the last change counts as one. */
const STEPS = 4_000_000;

function changes(old: string[], next: string[]): Change[] {
	let start = 0, oldEnd = old.length, nextEnd = next.length;
	while (start < oldEnd && start < nextEnd && old[start] === next[start]) start++;
	while (oldEnd > start && nextEnd > start && old[oldEnd - 1] === next[nextEnd - 1]) { oldEnd--; nextEnd--; }
	const rows = oldEnd - start, columns = nextEnd - start;
	if (!rows && !columns) return [];
	if (!rows || !columns || rows * columns > STEPS) return [{ from: start, to: oldEnd, lines: next.slice(start, nextEnd) }];
	// How many lines the rest of both have in common, from every pair of places.
	const width = columns + 1, common = new Uint32Array((rows + 1) * width);
	for (let row = rows - 1; row >= 0; row--) for (let column = columns - 1; column >= 0; column--)
		common[row * width + column] = old[start + row] === next[start + column] ? common[(row + 1) * width + column + 1] + 1 : Math.max(common[(row + 1) * width + column], common[row * width + column + 1]);
	const found: Change[] = [];
	let row = 0, column = 0, open: Change | null = null;
	while (row < rows || column < columns) {
		if (row < rows && column < columns && old[start + row] === next[start + column]) { open = null; row++; column++; continue; }
		if (!open) found.push(open = { from: start + row, to: start + row, lines: [] });
		if (column >= columns || (row < rows && common[(row + 1) * width + column] >= common[row * width + column + 1])) { row++; open.to = start + row; }
		else open.lines.push(next[start + column++]);
	}
	return found;
}
const same = (a: Change, b: Change) => a.from === b.from && a.to === b.to && a.lines.length === b.lines.length && a.lines.every((line, at) => line === b.lines[at]);

/** `mine` and `theirs`, both made from `base`, as one text. Null: they changed the same place, and only a person can say what counts. */
export function together(base: string, mine: string, theirs: string): string | null {
	if (theirs === base || mine === theirs) return mine;
	if (mine === base) return theirs;
	const old = base.split('\n'), own = changes(old, mine.split('\n')), others = changes(old, theirs.split('\n')), text: string[] = [];
	let at = 0;
	while (own.length || others.length) {
		const first = !others.length || (own.length && own[0].from <= others[0].from) ? own : others, rest = first === own ? others : own, next = first.shift()!;
		if (rest.length && rest[0].from <= next.to) {
			if (!same(next, rest[0])) return null;
			rest.shift();
		}
		text.push(...old.slice(at, next.from), ...next.lines);
		at = next.to;
	}
	return [...text, ...old.slice(at)].join('\n');
}
