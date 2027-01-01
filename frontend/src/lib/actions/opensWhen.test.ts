import { expect, test } from 'bun:test';
import { opensWhen } from './opensWhen';

const SRC = new URL('../..', import.meta.url).pathname;

test('a fold moves when its value turns, and stays the way a person left it otherwise', () => {
	const fold = { open: true } as HTMLDetailsElement;
	const said = opensWhen(fold, false);
	expect(fold.open).toBe(false);

	fold.open = true; // somebody opens it
	said.update(false); // something beside it changed
	expect(fold.open).toBe(true);

	said.update(true);
	fold.open = false; // and shuts it
	said.update(true);
	expect(fold.open).toBe(false);

	said.update(false);
	said.update(true);
	expect(fold.open).toBe(true);
});

/** Every `<details …>` tag of a component; braces may hold a `>`. */
function folds(source: string): string[] {
	const tags: string[] = [];
	for (const { index } of source.matchAll(/<details\b/g)) {
		let depth = 0, end = index;
		while (end < source.length && (depth > 0 || source[end] !== '>')) {
			if (source[end] === '{') depth++;
			else if (source[end] === '}') depth--;
			end++;
		}
		tags.push(source.slice(index, end + 1));
	}
	return tags;
}

test('no fold is set again by what changes beside it', async () => {
	const found: string[] = [];
	let seen = 0;
	for await (const file of new Bun.Glob('**/*.svelte').scan(SRC)) {
		for (const tag of folds(await Bun.file(SRC + file).text())) {
			seen++;
			// One that hears its own toggle keeps what the person did; a bare `open` is only how it starts.
			if (/\sopen=\{|\{open\}/.test(tag) && !/\son:?toggle=/.test(tag)) found.push(`${file}: ${tag}`);
		}
	}
	expect(seen).toBeGreaterThan(30);
	expect(found, 'use:opensWhen={…} (src/lib/actions/opensWhen.ts) or bind:open').toEqual([]);
});
