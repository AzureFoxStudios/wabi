/**
 * Puts something where its token stands, in sanitized HTML. In one pass: a token inside what was put in stays a word.
 * Inside a tag (the address or the title of a link) there is no room for an element: its quotes would end the
 * attribute, and the rest of the tag would become part of the page. `inTag` gives plain text for there.
 */
export function putIntoHtml(html: string, token: RegExp, inText: (token: string) => string, inTag: (token: string) => string): string {
	return html.replace(/<(?:[^>"]|"[^"]*")*>|[^<]+/g, (part) => part.startsWith('<')
		? part.replace(token, (one) => escapeHtml(inTag(one)))
		: part.replace(token, (one) => inText(one)));
}

export const escapeHtml = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
