import type { EditorView } from '@codemirror/view';
import { flowAt, putFlow } from './fences';
import { openFlowMaker } from './make';

/** For a page that is being written: a new map at the caret, or the one the caret is in. */
export function makeFlow(view: EditorView): void {
	const { from, to } = view.state.selection.main;
	const here = from === to ? flowAt(view.state.doc.toString(), from) : null;
	void openFlowMaker({
		source: here?.source,
		put: (source) => {
			if (!view.dom.isConnected || view.state.readOnly) return false;
			const now = view.state.selection.main;
			const text = view.state.doc.toString();
			const next = putFlow(text, now.from, now.to, source);
			// Only what is different, so that taking it back takes back the map and nothing else.
			let same = 0;
			while (same < text.length && same < next.text.length && text[same] === next.text[same]) same++;
			let end = 0;
			while (end < text.length - same && end < next.text.length - same && text[text.length - 1 - end] === next.text[next.text.length - 1 - end]) end++;
			view.dispatch({ changes: { from: same, to: text.length - end, insert: next.text.slice(same, next.text.length - end) }, selection: { anchor: next.cursor }, userEvent: 'input', scrollIntoView: true });
			requestAnimationFrame(() => view.focus());
			return true;
		}
	});
}
