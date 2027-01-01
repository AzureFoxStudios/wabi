import { expect, test } from 'bun:test';
import katex from 'katex';
import { addressIn, askUntilThere, drawFormula, formulaHtml, katexIn, once, placeFormulas, type Formula } from './formulas';

test('until it is drawn, a formula stands there as it was written and can do nothing', () => {
	expect(formulaHtml('a < b', false)).toBe('<wabi-math class="is-coming">a &lt; b</wabi-math>');
	expect(formulaHtml('x" onclick="alert(1)</wabi-math><img src=x>', true)).toBe(
		'<wabi-math class="is-coming" data-display>x&quot; onclick=&quot;alert(1)&lt;/wabi-math&gt;&lt;img src=x&gt;</wabi-math>'
	);
});

test('a formula is drawn, and a wrong one stays readable', () => {
	expect(drawFormula(katex, 'x^2', false)).toStartWith('<span class="katex">');
	expect(drawFormula(katex, 'x^2', true)).toContain('katex-display');
	expect(drawFormula(katex, '\\frac{1', false)).toContain('katex-error');
	const broken = { renderToString: () => { throw new Error('no'); } } as unknown as typeof katex;
	expect(drawFormula(broken, '<b>', false)).toBe('<code class="katex-error">&lt;b&gt;</code>');
});

test('what did not arrive is asked for again, with longer pauses, and no more once nobody wants it', async () => {
	const pauses: number[] = [];
	const pause = async (ms: number) => { pauses.push(ms); };
	let asked = 0;
	expect(await askUntilThere(async () => { if (++asked < 7) throw new Error('lost'); return 'here'; }, () => true, pause)).toBe('here');
	expect(pauses).toEqual([2_000, 5_000, 15_000, 60_000, 60_000, 60_000]);
	asked = 0;
	expect(await askUntilThere(async () => { asked++; throw new Error('lost'); }, () => asked < 2, pause)).toBeNull();
	expect(asked).toBe(2);
});

test('what is there or on its way is not fetched twice, and what failed is', async () => {
	let asked = 0;
	const ask = once(async () => { if (++asked === 1) throw new Error('lost'); return asked; });
	await expect(ask()).rejects.toThrow('lost');
	expect(asked).toBe(1);
	expect(await Promise.all([ask(), ask()])).toEqual([2, 2]);
	expect(await ask()).toBe(2);
});

test('the address of the script stands in the line that loads it, and KaTeX is found under any name', () => {
	const here = 'http://192.168.1.23:3001/_app/immutable/chunks/app.js';
	expect(addressIn('()=>e(()=>import(`./C4f_-x.js`),__vite__mapDeps([0,1]),import.meta.url)', here)).toBe('http://192.168.1.23:3001/_app/immutable/chunks/C4f_-x.js');
	expect(addressIn('() => import("/node_modules/.vite/deps/katex.js?v=1")', here)).toBe('http://192.168.1.23:3001/node_modules/.vite/deps/katex.js?v=1');
	expect(addressIn('() => load()', here)).toBeNull();
	expect(katexIn({ n: 1, t: katex })).toBe(katex);
	expect(katexIn({ default: katex })).toBe(katex);
	expect(katexIn({ a: null })).toBeUndefined();
});

const formula = (index: number, tex: string, displayMode = false): Formula => ({ token: `WABIMATH${index}X`, tex, displayMode, source: `$${tex}$` });
const TOKENS = /WABIMATH\d+X/g;

test('a formula goes where its place is, and nowhere into a tag', () => {
	const many = Array.from({ length: 11 }, (_, index) => formula(index, `x_${index}`));
	expect(placeFormulas('<p>a WABIMATH1X, WABIMATH10X and WABIMATH77X</p>', many, TOKENS)).toBe(
		`<p>a ${formulaHtml('x_1', false)}, ${formulaHtml('x_10', false)} and WABIMATH77X</p>`
	);
	// As the sanitizer hands it on: signs in a title stay as they are, in some browsers.
	expect(placeFormulas('<a href="https://a.example/WABIMATH0X" title="<img src=x onerror=alert(1)>">WABIMATH0X</a>', [formula(0, 'b" c')], TOKENS)).toBe(
		`<a href="https://a.example/$b&quot; c$" title="<img src=x onerror=alert(1)>">${formulaHtml('b" c', false)}</a>`
	);
});

test('formulas that name each other do not grow', () => {
	const chain = Array.from({ length: 60 }, (_, index) => formula(index, `WABIMATH${index + 1}X+WABIMATH${index + 1}X`));
	expect(placeFormulas(chain.map(({ token }) => token).join(' '), chain, TOKENS).length).toBeLessThan(60 * 100);
});
