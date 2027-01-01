/** Hidden words that nobody has opened there. */
export const CLOSED = '.spoiler[data-spoiler="true"]:not(.revealed)';
/** Said on what holds the words when somebody opens or closes a cover in them, where the words are not drawn anew for it. */
export const COVER_TURNED = 'wabi-cover-turned';
/**
 * What a page holds and does not say: rules, the letter in place of a picture, a word for a screen reader,
 * the keys that come up under the pointer. And the clock in the name line, which says the same as the one
 * in the margin: a row shows only one of them.
 */
export const UNSAID = 'style, script, .avatar-placeholder, .sr-only, .message-actions, .timestamp:not(.timestamp--full)';
/** No words either: what a player says where it cannot play, and a drawn flow map, whose lines stand in front of it. */
const NO_WORDS = `audio, video, .flow-place, ${UNSAID}`;
const TABLE_PART = /^(?:t[dhr]|thead|tbody|tfoot)$/;
const BLOCK = /^(?:article|blockquote|div|dd|dl|dt|figcaption|figure|h[1-6]|li|ol|p|pre|section|table|tr|ul)$/;

/**
 * The words of a part of a page that is copied by Wabi and not by the browser: its lines, an empty one behind
 * a paragraph, a tab between two cells of a table, and code with all its blanks. `closed` stands where nobody
 * has opened hidden words.
 */
export function copiedText(part: Node, closed = ''): string {
	const lines: string[] = [];
	let line = '', gap = false;
	const end = (empty = false, code = false) => {
		const words = line.trim() !== '';
		if (words && gap && lines.length) lines.push('');
		if (words || empty) { lines.push(line.replace(code ? /\n$/ : / +$/, '')); gap = false; }
		line = '';
	};
	const read = (node: Node, inCode: boolean): void => {
		const parts = Array.from(node.childNodes) as Element[];
		for (const [at, one] of parts.entries()) {
			if (one.nodeType === 3) {
				if (inCode) { line += one.nodeValue; continue; }
				// Blanks between two cells or two rows are how the page is written.
				if (!one.nodeValue!.trim() && [parts[at - 1], parts[at + 1]].some((beside) => TABLE_PART.test(beside?.localName ?? ''))) continue;
				// A line end between two blocks is none. One in words is, as in a translation.
				one.nodeValue!.split('\n').forEach((words, index) => {
					if (index > 0) end(index > 1);
					words = words.replace(/[ \t\r]+/g, ' ');
					line += /\s/.test(line.slice(-1) || ' ') ? words.replace(/^ /, '') : words;
				});
				continue;
			}
			if (one.nodeType !== 1 || one.matches(NO_WORDS)) continue;
			if (one.localName === 'br') { end(true); continue; }
			if (one.matches(CLOSED)) { line += closed; continue; }
			const block = BLOCK.test(one.localName);
			if (block) end();
			if (/^t[dh]$/.test(one.localName) && one.previousElementSibling) line += '\t';
			read(one, inCode || one.localName === 'pre');
			if (block) end(false, one.localName === 'pre');
			if (one.localName === 'p') gap = true;
		}
	};
	read(part, false);
	end();
	return lines.join('\n');
}
