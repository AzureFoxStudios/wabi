/**
 * Paste for the writing surface: copied HTML becomes Markdown (`htmlMarkdown.ts`) instead of raw
 * markup. Plain-text pastes, pastes inside fenced code, and Ctrl Shift V (paste as plain text)
 * keep the browser's own text paste.
 */
import { EditorView } from '@codemirror/view';
import type { Extension } from '@codemirror/state';
import { fencedLines } from './writingBlocks';
import { convertHtml } from './htmlMarkdown';

export { htmlToMarkdown, type PasteNode } from './htmlMarkdown';

/**
 * Paste handler: formatted HTML becomes Markdown at the selection (one undo step). Falls through
 * to the browser's paste for plain text, an HTML that carried no formatting, fenced code, a
 * read-only page, and Ctrl Shift V.
 */
export function writingPaste(): Extension {
	let plainUntil = 0;
	return EditorView.domEventHandlers({
		keydown(event) {
			if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === 'v') plainUntil = Date.now() + 1500;
			return false;
		},
		paste(event, view) {
			if (Date.now() < plainUntil) {
				plainUntil = 0;
				return false;
			}
			if (view.state.readOnly) return false;
			const html = event.clipboardData?.getData('text/html') ?? '';
			if (!html) return false;
			const fenced = fencedLines(view.state);
			if (view.state.selection.ranges.some((range) => fenced.has(view.state.doc.lineAt(range.head).number))) return false;
			const converted = convertHtml(html);
			if (!converted || !converted.formatted) return false;
			event.preventDefault();
			view.dispatch({ ...view.state.replaceSelection(converted.markdown), userEvent: 'input.paste', scrollIntoView: true });
			return true;
		}
	});
}
