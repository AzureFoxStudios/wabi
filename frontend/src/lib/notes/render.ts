import { inkPreview } from './ink';
import { Marked } from 'marked';
import DOMPurify from 'dompurify';
import { parseNoteLinks } from './links';
import { flowBlock, onlyFlowClasses } from '../flow/fences';

const escape = (text: string) => text.replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[character]!));
// Independent instance: Notes must not reconfigure the shared chat renderer.
const markdown = new Marked({ renderer: { code: ({ text, lang }) => flowBlock(lang, text), checkbox: ({ checked }) => checked ? '☑ ' : '☐ ', image: ({ text, href }) => inkPreview(href) ? `<img src="${escape(href)}" alt="${escape(text)}"/>` : escape(text) } });
/** Local wiki links are resolved by the workspace; Markdown cannot execute HTML. */
export function renderNote(text: string): string {
	if (typeof window === 'undefined') return '';
	const links = parseNoteLinks(text);
	const marker = `WABINOTELINK${crypto.randomUUID().replaceAll('-', '')}X`;
	let source = text;
	for (let index = links.length - 1; index >= 0; index--) {
		const link = links[index];
		source = source.slice(0, link.from) + `${marker}${index}X` + source.slice(link.to);
	}
	let html = markdown.parse(source, { async: false });
	for (const [index, link] of links.entries()) {
		html = html.replaceAll(`${marker}${index}X`, `<a href="#wabi-note-${index}">${escape(link.label ?? link.title)}</a>`);
	}
	const body = DOMPurify.sanitize(html, {
		ALLOWED_TAGS: ['p', 'br', 'hr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'strong', 'em', 'del', 'blockquote', 'pre', 'code', 'ul', 'ol', 'li', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'a', 'img'],
		ALLOWED_ATTR: ['href', 'title', 'start', 'src', 'alt', 'class'],
		ALLOW_DATA_ATTR: false,
		RETURN_DOM: true
	});
	onlyFlowClasses(body);
	// Only a note's own drawing may show: an <img> typed or imported as HTML would fetch from any host.
	// The document DOMPurify returns is inert, so nothing has loaded yet.
	for (const image of body.querySelectorAll('img')) if (!inkPreview(image.getAttribute('src') ?? '')) image.remove();
	return body.innerHTML;
}
