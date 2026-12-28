<script lang="ts">
	import type { SyntaxNode } from '@lezer/common';
	import { syntaxTree } from '@codemirror/language';
	import type { EditorView } from '@codemirror/view';
	import TextSuggestions from '$lib/components/TextSuggestions.svelte';
	import { writingCompletion } from './writingCompletion';
	import { runEdit } from './writingSurface';
	import type { WritingController } from './writingController.svelte';

	let { controller, view }: { controller: WritingController; view: EditorView } = $props();
	let popup = $state<TextSuggestions>();
	$effect(() => {
		const owner = controller;
		owner.completion = popup;
		return () => { owner.completion = undefined; };
	});

	function read() {
		const { state, composing } = view;
		const { main, ranges } = state.selection;
		if (state.readOnly || !view.contentDOM.isContentEditable || composing || !main.empty || ranges.length !== 1) return null;
		const line = state.doc.lineAt(main.head);
		const before = line.text.slice(0, main.head - line.from);
		if (/^\s*#+$/.test(before)) return null;
		if (controller.markdown) {
			for (let node: SyntaxNode | null = syntaxTree(state).resolveInner(main.head, -1); node; node = node.parent) {
				if (/^(FencedCode|CodeBlock|InlineCode|URL|LinkReference|Autolink|HTMLBlock)$/.test(node.name)) return null;
			}
		}
		// A host-specific grammar owns its entire token, including spaces and
		// aliases. Do not open a competing emoji/mention menu inside a link.
		if (/\[\[[^\]]*$/.test(before)) {
			const sources = state.facet(writingCompletion);
			if (!sources.length) return null;
			return { before, offset: line.from, provider: () => {
				for (const source of sources) {
					const result = source(view);
					if (result) return result;
				}
				return null;
			} };
		}
		return { before, offset: line.from };
	}

	function anchor() {
		const box = view.coordsAtPos(view.state.selection.main.head);
		return box && new DOMRect(box.left, box.top, 1, box.bottom - box.top);
	}

	function replace(from: number, to: number, insert: string) {
		const caret = from + insert.length;
		runEdit(view, { from, to, insert, anchor: caret, head: caret }, 'input.complete');
	}
</script>

<TextSuggestions field={view.contentDOM} bind:this={popup} {read} {anchor} {replace} />
