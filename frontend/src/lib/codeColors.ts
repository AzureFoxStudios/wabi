// Code in messages, the wiki, the forum and the journal. The core of Prism knows a few languages (HTML, CSS, JavaScript).
// The others (prismGrammars.ts) come with the first block somebody sees that needs one. Until then the code stands there
// in one color, and it can be read and copied.
//
// Code that waits is an element of its own, for the same reason as a formula (formulas.ts): the text around it reaches
// the page as a string, in several places, and it colors itself wherever it turns up.
import Prism, { ensurePrismGrammars } from './prism';
import { escapeHtml } from './putIntoHtml';

/** What the download adds to the core. Nobody fetches it for a block that names something else. */
export const COMING: ReadonlySet<string> = new Set('bash c cpp cs csharp dotnet go java json jsx markdown md py python rb ruby rust sh shell sql toml ts tsx typescript webmanifest yaml yml'.split(' '));

const isHere = (language: string) => typeof Prism.languages[language] === 'object';
/** Whether code in this language gets colors, now or as soon as they are there. */
export const hasColors = (language: string): boolean => isHere(language) || COMING.has(language);

/** The code in its colors, or as it is while they are on their way. */
export function colorCode(code: string, language: string): string {
	if (!isHere(language)) return escapeHtml(code);
	try {
		return Prism.highlight(code, Prism.languages[language], language);
	} catch (error) {
		console.error('Prism highlighting failed for', language, ':', error);
		return escapeHtml(code);
	}
}

const BLOCK_IN_ONE_COLOR = /(<pre class="language-([\w-]+)"><code class="language-\2">)([^<]+)(?=<\/code><\/pre>)/g;
/** Marks the code that waits for its colors. After the sanitizer, which takes this element out of anything a person wrote. */
export const colorsLater = (html: string): string => html.replace(BLOCK_IN_ONE_COLOR, (block, start: string, language: string, code: string) =>
	COMING.has(language) && !isHere(language) ? `${start}<wabi-code data-language="${language}">${code}</wabi-code>` : block);

if (typeof customElements !== 'undefined' && !customElements.get('wabi-code')) {
	customElements.define('wabi-code', class extends HTMLElement {
		connectedCallback() {
			if (isHere(this.dataset.language ?? '')) this.color();
			else void ensurePrismGrammars().then(() => { if (this.isConnected) this.color(); });
		}
		color() {
			const colored = document.createElement('template');
			colored.innerHTML = colorCode(this.textContent ?? '', this.dataset.language ?? '');
			this.replaceWith(colored.content);
		}
	});
}
