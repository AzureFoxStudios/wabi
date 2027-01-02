/**
 * A list whose rows open something is a list of things, and a thing has its menu (`use:thing`, or
 * a menu of its own). This reads the source: it finds rows made with `{#each}` that open what they
 * are made from. One menu in a row counts for the whole row, and it cannot see every way to write a
 * list; `scripts/right-click-browser-smoke.mjs` opens the menus themselves.
 */
import { expect, test } from 'bun:test';
import { Glob } from 'bun';
import { NO_MENU } from './thingMenus.allowlist';

const SRC = new URL('../../', import.meta.url).pathname;
const OPENS = /\b(?:on)?(?:open|show|view|go|goTo|navigate|jump|enter|visit|switch|handle\w*Click|select(?:Thread|Page|Project|Entry|Note|Card|File))[A-Z]?\w*\(/;

/** The text of every `{#each}` with the ones inside it left out. */
function lists(text: string): { items: string; one: string; rows: string }[] {
	const open: { from: number; holes: [number, number][] }[] = [];
	const found: { items: string; one: string; rows: string }[] = [];
	for (const mark of text.matchAll(/\{#each\s|\{\/each\}/g)) {
		if (mark[0] !== '{/each}') { open.push({ from: mark.index, holes: [] }); continue; }
		const list = open.pop();
		if (!list) continue;
		const end = mark.index + mark[0].length;
		open.at(-1)?.holes.push([list.from, end]);
		let rows = '', at = list.from;
		for (const [from, to] of list.holes) { rows += text.slice(at, from); at = to; }
		rows += text.slice(at, end);
		const head = /^\{#each\s+([\s\S]*?)\s+as\s+(\w+)\b/.exec(rows);
		if (head) found.push({ items: head[1].replace(/\s+/g, ' '), one: head[2], rows });
	}
	return found;
}

async function without(): Promise<string[]> {
	const found: string[] = [];
	for await (const path of new Glob('**/*.svelte').scan(SRC)) {
		if (/^lib\/showcase\//.test(path)) continue;
		for (const { items, one, rows } of lists(await Bun.file(SRC + path).text())) {
			if (/use:thing|contextmenu|longpress|\bitself=/.test(rows)) continue;
			const named = new RegExp(`\\b${one}\\b`);
			const presses = [...rows.matchAll(/on:?[cC]lick(?:\|\w+)*=\{((?:[^{}]|\{[^{}]*\})*)\}/g)].map((match) => match[1]);
			const links = [...rows.matchAll(/<a\b[^>]*\bhref=\{([^}]*)\}/g)].map((match) => match[1]);
			if (presses.some((press) => OPENS.test(press) && named.test(press)) || links.some((link) => named.test(link))) found.push(`${path}: ${items}`);
		}
	}
	return [...new Set(found)].sort();
}

test('every list whose rows open something has a menu, or says why not', async () => {
	const all = await without();
	expect(all.filter((list) => !NO_MENU.some(({ where }) => where === list))).toEqual([]);
	// An entry nothing needs any more would hide the next list.
	expect(NO_MENU.filter(({ where }) => !all.includes(where)).map(({ where }) => where)).toEqual([]);
	expect(NO_MENU.every(({ why }) => why.length > 15)).toBe(true);
});
