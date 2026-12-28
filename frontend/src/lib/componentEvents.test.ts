// GOOD TEST. Caught: a picture in an album's list did not open and the small map's search found
//   nothing: both waited for an event that was never sent. Fixed in 668fa6c84.
import { describe, expect, test } from 'bun:test';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

const SRC = resolve(import.meta.dir, '..');
const files = (readdirSync(SRC, { recursive: true }) as string[]).filter((name) => name.endsWith('.svelte')).map((name) => join(SRC, name));
const read = (file: string) => readFileSync(file, 'utf8').replace(/<!--[^]*?-->/g, (gone) => gone.replace(/[^\n]/g, ''));

/** The events a component can send: what it dispatches itself and what it passes on from a child. */
export function sends(source: string): Set<string> {
	const sent = new Set<string>();
	for (const [, name] of source.matchAll(/(\w+)\s*=\s*createEventDispatcher\b/g))
		for (const [, event] of source.matchAll(new RegExp(`\\b${name}\\(\\s*['"\`]([\\w:-]+)['"\`]`, 'g'))) sent.add(event);
	for (const [, event] of source.matchAll(/\son:([\w-]+)(?:\|\w+)*(?=[\s/>])/g)) sent.add(event);
	return sent;
}

/** Every component used in a template, with its attributes and its line. */
export function* uses(source: string): Generator<{ name: string; attributes: string; line: number }> {
	for (const match of source.matchAll(/<([A-Z]\w*)\b/g)) {
		let end = match.index + match[0].length, depth = 0, quote = '';
		for (; end < source.length; end++) {
			const c = source[end];
			if (quote) { if (c === quote && source[end - 1] !== '\\') quote = ''; }
			else if (c === '"' || c === "'" || (depth && c === '`')) quote = c;
			else if (c === '{') depth++;
			else if (c === '}') depth--;
			else if (c === '>' && !depth) break;
		}
		yield { name: match[1], attributes: source.slice(match.index + match[0].length, end), line: source.slice(0, match.index).split('\n').length };
	}
}

describe('events between components', () => {
	test('the reader of this test finds events and listeners', () => {
		expect([...sends(`const dispatch = createEventDispatcher(); dispatch('open', 1)
<Row on:close on:click|stopPropagation={() => go()} />`)].sort()).toEqual(['close', 'open']);
		expect([...uses(`<p>a</p>\n<Row a={b > c ? '}' : "x"} on:open={() => go()} />`)]).toEqual([{ name: 'Row', attributes: ` a={b > c ? '}' : "x"} on:open={() => go()} /`, line: 2 }]);
	});

	/**
	 * `on:open` on a component that takes an `onOpen` prop compiles and does nothing: the click is lost.
	 * Not looked at: `<svelte:component this={…}>`, where only the running app knows the component.
	 */
	test('nobody listens for an event the component never sends', () => {
		const lost: string[] = [];
		let checked = 0;
		for (const file of files) {
			const source = read(file);
			const imported = new Map([...source.matchAll(/import\s+(\w+)\s+from\s+['"]([^'"]+\.svelte)['"]/g)].map(([, name, path]) => [name, path]));
			for (const { name, attributes, line } of uses(source)) {
				const path = imported.get(name);
				if (!path) continue;
				const child = path.startsWith('$lib/') ? join(SRC, 'lib', path.slice(5)) : resolve(dirname(file), path);
				if (!existsSync(child)) continue;
				const sent = sends(read(child));
				for (const [, event] of attributes.matchAll(/\son:([\w-]+)/g)) {
					checked++;
					if (!sent.has(event)) lost.push(`${relative(SRC, file)}:${line} <${name}> on:${event}`);
				}
			}
		}
		expect(checked, 'the listeners this test looked at').toBeGreaterThan(50);
		expect(lost).toEqual([]);
	});
});
