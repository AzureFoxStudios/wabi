import { Facet } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import type { CompletionBatch } from '$lib/suggestions/providers';

// A writing host can supply context-sensitive entries without mounting a
// second CodeMirror popup. Only editors that install this facet participate.
export const writingCompletion = Facet.define<(view: EditorView) => CompletionBatch | null>();
