/** Hidden words that nobody has opened there. */
export const CLOSED = '.spoiler[data-spoiler="true"]:not(.revealed)';
/**
 * What is no word of the page: rules, what a player says where it cannot play, the letter in place of a
 * picture, a word for a screen reader, the keys that come up under the pointer. And the clock in the name
 * line, which says the same as the one in the margin: a row shows only one of them.
 */
const NO_WORDS = 'style, script, audio, video, .avatar-placeholder, .sr-only, .message-actions, .timestamp:not(.timestamp--full)';
const BLOCK = /^(?:article|blockquote|div|dd|dl|dt|figcaption|figure|h[1-6]|li|ol|p|pre|section|table|tr|ul)$/;

/**
 * The words of a part of a page that is copied by Wabi and not by the browser: its lines, an empty one behind
 * a paragraph, a tab between two cells of a table, and code with all its blanks. `closed` stands where nobody
 * has opened hidden words.
 */
export function copiedText(part: Node, closed = ''): string {
	const lines: string[] = [];
	let line = '', gap = false;
	const end = (empty = false) => {
		const words = line.trim() !== '';
		if (words && gap && lines.length) lines.push('');
		if (words || empty) { lines.push(line.replace(/(?: +|\n)$/, '')); gap = false; }
		line = '';
	};
	const read = (node: Node, inCode: boolean): void => {
		for (const one of Array.from(node.childNodes) as Element[]) {
			if (one.nodeType === 3) {
				if (inCode) { line += one.nodeValue; continue; }
				// A line end between two blocks is none. One in words is, as in a translation.
				one.nodeValue!.split('\n').forEach((words, at) => {
					if (at > 0) end(at > 1);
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
			if (block) end();
			if (one.localName === 'p') gap = true;
		}
	};
	read(part, false);
	end();
	return lines.join('\n');
}
