import { expect, test } from 'bun:test';
import { get } from 'svelte/store';
import { COMING, colorCode, colorsLater, hasColors } from './codeColors';
import Prism, { ensurePrismGrammars, grammarsHere } from './prism';
import { renderLayersWithBlend } from './whiteboard/boardRenderer';
import { CODE_TEXT_COLOR, TOKEN_COLORS } from './whiteboard/codeHighlight';

const block = (language: string, code: string) => `<pre class="language-${language}"><code class="language-${language}">${code}</code></pre>`;
const known = () => Object.keys(Prism.languages).filter((name) => typeof Prism.languages[name] === 'object');
const core = known();

const written: string[][] = [];
/** What a board writes on a card with this code, each piece with its color. Nothing, when it keeps the drawing it has. */
function card(code: string, language: string) {
	const page = globalThis as { document?: unknown }, before = page.document;
	written.length = 0;
	const canvas = () => {
		let fill = '';
		const calls: Record<string, unknown> = { fillText: (text: string) => written.push([text, fill]), measureText: (text: string) => ({ width: text.length * 8 }), getTransform: () => ({ a: 1, b: 0 }) };
		const context = new Proxy({}, { get: (_, name) => calls[String(name)] ?? (() => {}), set: (_, name, value) => { if (name === 'fillStyle') fill = value; return true; } });
		return { width: 0, height: 0, getContext: () => context };
	};
	page.document = { createElement: canvas };
	try {
		const thing = { id: 'card', type: 'code', code, language, x: 0, y: 0, width: 300, height: 80, zIndex: 1, opacity: 1, strokeWidth: 1, strokeColor: '#111111', layerId: 'colors', updatedAt: 1, fontSize: 13 };
		renderLayersWithBlend(canvas().getContext() as never, [thing] as never, { x: 0, y: 0, zoom: 1 }, [{ id: 'colors', order: 0, name: '', visible: true, opacity: 1 }] as never, 800, 600, 1);
	} finally { page.document = before; }
	return written.filter(([text]) => text !== language);
}

// In this order: nothing before the last test asks for the languages.
test('until its language is there, code stands there as it was written, marked to get its colors', () => {
	expect(get(grammarsHere)).toBe(false);
	expect(colorCode('if a < b { "&" }', 'rust')).toBe('if a &lt; b { &quot;&amp;&quot; }');
	expect(colorsLater(`<p>Look:</p>${block('rust', 'a &lt; b')}<p>and</p>${block('c++', 'x')}${block('python', 'def f(): pass\n')}`)).toBe(
		`<p>Look:</p>${block('rust', '<wabi-code data-language="rust">a &lt; b</wabi-code>')}<p>and</p>${block('c++', 'x')}${block('python', '<wabi-code data-language="python">def f(): pass\n</wabi-code>')}`
	);
});

test('the core colors HTML, CSS and JavaScript at once: nothing waits there', () => {
	for (const language of ['javascript', 'js', 'css', 'html', 'markup']) {
		expect(hasColors(language)).toBe(true);
		expect(colorsLater(block(language, 'a'))).toBe(block(language, 'a'));
	}
	expect(colorCode('const a = 1;', 'javascript')).toContain('<span class="token keyword">const</span>');
});

test('a block that names something else gets no colors, and nobody fetches any for it', () => {
	for (const word of ['', 'nonsense', 'title=main.rs', 'extend', 'DFS', 'constructor']) {
		expect(hasColors(word)).toBe(false);
		expect(colorsLater(block(word, 'a'))).toBe(block(word, 'a'));
	}
});

test('with the languages there, code is colored at once and keeps its words, on a board too', async () => {
	expect(card('fn main() {}', 'rust')).toEqual([['fn main() {}', CODE_TEXT_COLOR]]); // a board asks for them
	expect(card('fn main() {}', 'rust')).toEqual([]);
	await ensurePrismGrammars();
	expect(get(grammarsHere)).toBe(true);
	expect(known().filter((name) => !core.includes(name)).sort()).toEqual([...COMING].sort());
	expect(card('fn main() {}', 'rust')[0]).toEqual(['fn', TOKEN_COLORS.keyword]); // and draws the same card again
	const colored = colorCode('fn main() { a < b }', 'rust');
	expect(colored).toContain('<span class="token keyword">fn</span>');
	expect(colored.replace(/<[^>]+>/g, '')).toBe('fn main() { a &lt; b }');
	expect(colorsLater(block('rust', colored))).toBe(block('rust', colored));
	expect(colorsLater(block('rust', 'main'))).toBe(block('rust', 'main'));
});
