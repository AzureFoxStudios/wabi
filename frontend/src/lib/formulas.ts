// Formulas (`$x^2$`) in messages, the wiki, the forum and the journal. What draws them, KaTeX, is a tenth of the app
// and comes with the first formula somebody sees. Until then the formula stands there as it was written.
//
// A formula is an element of its own, because the text around it reaches the page as a string, in seven places: it
// draws itself wherever it turns up, and no place has to ask whether KaTeX has arrived meanwhile.
import formulaStyles from 'katex/dist/katex.min.css?url';
import './formulas.css';

type Katex = Pick<typeof import('katex').default, 'renderToString'>;

const AGAIN_AFTER_MS = [2_000, 5_000, 15_000, 60_000];
const DRAWN_LIMIT = 500;

const escape = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** What stands in the text. It goes in after the sanitizer, which takes this element out of anything a person wrote. */
export const formulaHtml = (tex: string, displayMode: boolean): string =>
	`<wabi-math class="is-coming"${displayMode ? ' data-display' : ''}>${escape(tex)}</wabi-math>`;

/** `token` holds its place while the text is worked on, `source` is how it was written, with its signs. */
export type Formula = { token: string; tex: string; displayMode: boolean; source: string };

/**
 * Puts the formulas where their tokens stand, in sanitized HTML. In one pass: a token inside a formula stays a word.
 * Inside a tag (the address or the title of a link) there is no room for an element: its quotes would end the
 * attribute, and the rest of the tag would become part of the page. There it goes back to what was written.
 */
export function placeFormulas(html: string, formulas: Formula[]): string {
	if (!formulas.length) return html;
	const known = new Map(formulas.map((formula) => [formula.token, formula]));
	const put = (text: string, as: (formula: Formula) => string) => text.replace(/WABIMATH\d+X/g, (token) => { const formula = known.get(token); return formula ? as(formula) : token; });
	return html.replace(/<(?:[^>"]|"[^"]*")*>|[^<]+/g, (part) => part.startsWith('<')
		? put(part, ({ source }) => escape(source))
		: put(part, ({ tex, displayMode }) => formulaHtml(tex, displayMode)));
}

export function drawFormula(katex: Katex, tex: string, displayMode: boolean): string {
	try {
		return katex.renderToString(tex, { throwOnError: false, displayMode, output: 'html', strict: 'ignore' });
	} catch {
		return `<code class="katex-error">${escape(tex)}</code>`;
	}
}

/** The words of an element, each formula as it was written: the same before and after it is drawn. */
export function writtenText(element: Element): string {
	const formulas = element.querySelectorAll<HTMLElement & { tex?: string | null }>('wabi-math');
	if (!formulas.length) return element.textContent ?? '';
	const copy = element.cloneNode(true) as Element;
	copy.querySelectorAll('wabi-math').forEach((one, index) => { one.textContent = formulas[index].tex ?? formulas[index].textContent; });
	return copy.textContent ?? '';
}

/** Asks until it is there, or until nobody wants it any more: then the answer is null. */
export async function askUntilThere<T>(ask: () => Promise<T>, wanted: () => boolean, pause: (ms: number) => Promise<void>): Promise<T | null> {
	for (let tries = 0; wanted(); tries++) {
		try { return await ask(); } catch { await pause(AGAIN_AFTER_MS[Math.min(tries, AGAIN_AFTER_MS.length - 1)]); }
	}
	return null;
}

/** What is there, or on its way, is not fetched a second time. Only what failed is. */
export function once<T>(ask: () => Promise<T>): () => Promise<T> {
	let got: Promise<T> | null = null;
	return () => (got ??= ask().catch((error) => { got = null; throw error; }));
}

const askForKatex = () => import('katex');
/** The address a build gave the file that such a line loads: it stands in the line itself. */
export function addressIn(line: string, from: string): string | null {
	const address = /\bimport\(\s*["'`]([^"'`]+)["'`]/.exec(line)?.[1];
	return address ? new URL(address, from).href : null;
}
/** In a file of the build the exports have other names. */
export const katexIn = (file: Record<string, unknown>): Katex | undefined =>
	[file, ...Object.values(file)].find((one): one is Katex => typeof (one as Katex | null)?.renderToString === 'function');

let scriptTries = 0;
const getScript = once(async () => {
	const address = addressIn(String(askForKatex), import.meta.url);
	// The app asks for a reload when a part of it is missing (failedScreenLoad.ts). Not for a formula: it can be read,
	// and it is asked for again. Safari does not say which part is missing, so there the notice comes all the same.
	const quiet = (event: Event & { payload?: unknown }) => { if (address && String(event.payload).includes(address)) event.stopImmediatePropagation(); };
	addEventListener('vite:preloadError', quiet, true);
	try {
		// Chrome never asks a second time for the address of a script it could not load.
		const file = scriptTries++ && address ? await import(/* @vite-ignore */ `${address}${address.includes('?') ? '&' : '?'}again=${scriptTries}`) : await askForKatex();
		const katex = katexIn(file);
		if (!katex) throw new Error('The script of the formulas holds no KaTeX');
		return katex;
	} finally {
		removeEventListener('vite:preloadError', quiet, true);
	}
});

/** Not as an import of the script: a stylesheet that got lost is not asked for a second time that way. */
const getStyles = once(() => new Promise<void>((done, failed) => {
	const link = document.createElement('link');
	link.rel = 'stylesheet';
	link.href = formulaStyles;
	link.onload = () => done();
	link.onerror = () => { link.remove(); failed(new Error('The styles of the formulas did not arrive')); };
	document.head.append(link);
}));

let katex: Katex | null = null;
let asking = false;
const waiting = new Set<{ draw(): void }>();
const drawn = new Map<string, string>();

async function getKatex(): Promise<void> {
	if (asking) return;
	asking = true;
	const arrived = await askUntilThere(
		async () => (await Promise.all([getScript(), getStyles()]))[0],
		() => waiting.size > 0,
		(ms) => new Promise((go) => {
			const goOn = () => { clearTimeout(timer); removeEventListener('online', goOn); go(); };
			const timer = setTimeout(goOn, ms);
			addEventListener('online', goOn);
		})
	);
	asking = false;
	if (!arrived) return waiting.size ? getKatex() : undefined;
	katex = arrived;
	for (const formula of [...waiting]) formula.draw();
	waiting.clear();
}

if (typeof customElements !== 'undefined' && !customElements.get('wabi-math')) {
	customElements.define('wabi-math', class extends HTMLElement {
		tex: string | null = null;
		connectedCallback() {
			if (!this.classList.contains('is-coming')) return; // only moved
			this.tex ??= this.textContent ?? '';
			if (katex) return this.draw();
			waiting.add(this);
			void getKatex();
		}
		disconnectedCallback() { waiting.delete(this); }
		draw() {
			const display = this.hasAttribute('data-display'), tex = this.tex ?? '', key = `${display}:${tex}`;
			let html = drawn.get(key);
			if (html === undefined) {
				html = drawFormula(katex!, tex, display);
				if (drawn.size >= DRAWN_LIMIT) drawn.clear();
				drawn.set(key, html);
			}
			// Through a template: the desktop's content policy drops style attributes parsed straight into the page,
			// and KaTeX places every part of a formula with them.
			const parsed = document.createElement('template');
			parsed.innerHTML = html;
			this.replaceChildren(parsed.content.cloneNode(true));
			this.classList.remove('is-coming');
		}
	});
}
