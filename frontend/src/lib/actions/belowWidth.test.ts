import { afterAll, beforeAll, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';

const before = globalThis.ResizeObserver;
let resized: (entries: { target: unknown }[]) => void = () => {};
const gone: unknown[] = [];
beforeAll(() => {
	(globalThis as { ResizeObserver: unknown }).ResizeObserver = class {
		constructor(heard: typeof resized) { resized = heard; }
		observe(): void {}
		unobserve(target: unknown): void { gone.push(target); }
	};
});
afterAll(() => { globalThis.ResizeObserver = before; });

function* sheets(): Generator<[path: string, text: string]> {
	const src = new URL('../../', import.meta.url).pathname;
	for (const path of readdirSync(src, { recursive: true, encoding: 'utf8' })) {
		if (/\.(css|svelte)$/.test(path)) yield [path, readFileSync(src + path, 'utf8')];
	}
}

test('an element says which widths it is under, and is only touched when it passes one', async () => {
	const { belowWidth } = await import('./belowWidth');
	let written = 0;
	const dataset = new Proxy({} as Record<string, string>, { set(all, name, value) { written++; all[name as string] = value; return true; } });
	const element = { offsetWidth: 700, dataset };
	const { destroy } = belowWidth(element as unknown as HTMLElement, [560, 640, 720]);
	const to = (width: number) => { element.offsetWidth = width; resized([{ target: element }]); return dataset.below; };
	expect(dataset.below).toBe('720');
	expect(to(641)).toBe('720');
	expect(written).toBe(1);
	expect(to(559)).toBe('560 640 720');
	// Put away for a while: nothing to measure.
	expect(to(0)).toBe('560 640 720');
	expect(to(560)).toBe('640 720');
	expect(to(900)).toBe('');
	destroy();
	expect(gone).toEqual([element]);
});

// WebKit styles everything in a size container again whenever it gets another size. Around a conversation that made
// pulling the edge of the side three times as slow in the Linux app.
test('no size container has a conversation in it', () => {
	const found = [...sheets()].filter(([, text]) => /container(?:-name|-type)?:\s*[^;]*\b(stream|dm-conversation|center-dm)\b/.test(text)).map(([path]) => path);
	expect(found).toEqual([]);
});

// One that was taken away leaves its questions behind, and nothing ever answers them.
test('every size container a rule asks for by name is there', () => {
	const all = [...sheets()], named = new Set(all.flatMap(([, text]) => [...text.matchAll(/\bcontainer(?:-name)?:\s*([a-z][\w-]*)/g)].map(([, name]) => name)));
	const lost = all.flatMap(([path, text]) => [...text.matchAll(/@container\s+(?!not\b)([a-z][\w-]*)/g)].filter(([, name]) => !named.has(name)).map(([, name]) => `${path}: ${name}`));
	expect(named.has('stage')).toBe(true);
	expect(lost).toEqual([]);
});
