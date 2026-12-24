/**
 * How code looks in an editor: the theme's own colour roles, so it follows every theme
 * (a stock editor theme brings its own background and stays dark on a light page).
 */
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import type { Extension } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { tags as t } from '@lezer/highlight';

const surface = EditorView.theme({
	// With reduced motion on, the app gives every property a transition of a hair's breadth. The
	// editor measures its lines in that first frame, at the old text size, and the line numbers
	// then drift away from their lines. Nothing in here may move gradually.
	'& *': { transitionProperty: 'none' },
	'&': { transitionProperty: 'none', height: '100%', color: 'var(--w-text)', backgroundColor: 'transparent', fontSize: 'calc(13px * var(--w-fs, 1))' },
	'&.cm-focused': { outline: 'none' },
	'.cm-scroller': { overflow: 'auto', fontFamily: 'var(--w-mono)', lineHeight: '1.6' },
	'.cm-content': { padding: '10px 0', caretColor: 'var(--w-text)' },
	'.cm-line': { padding: '0 16px 0 12px' },
	'.cm-gutters': { color: 'var(--w-faint)', backgroundColor: 'transparent', border: '0' },
	'.cm-lineNumbers .cm-gutterElement': { minWidth: '44px', padding: '0 4px 0 12px' },
	'.cm-activeLine, .cm-activeLineGutter': { backgroundColor: 'color-mix(in srgb, var(--w-text) 4%, transparent)' },
	'.cm-activeLineGutter': { color: 'var(--w-mute)' },
	'.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--w-text)' },
	'&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection': { backgroundColor: 'color-mix(in srgb, var(--w-accent) 26%, transparent)' },
	'.cm-matchingBracket, &.cm-focused .cm-matchingBracket': { backgroundColor: 'transparent', outline: '1px solid var(--w-line-strong)' },
	'.cm-tooltip': { color: 'var(--w-text)', backgroundColor: 'var(--w-lift)', border: 'var(--w-bw) solid var(--w-line-strong)', borderRadius: 'var(--radius-md)' },
	'.cm-tooltip-autocomplete ul li[aria-selected]': { color: 'var(--w-text)', backgroundColor: 'var(--w-raise)' }
});

/** The same roles the comparison view uses for the same kinds of word. */
const words = HighlightStyle.define([
	{ tag: [t.comment, t.meta], color: 'var(--w-faint)', fontStyle: 'italic' },
	{ tag: [t.keyword, t.operatorKeyword, t.modifier, t.controlKeyword, t.tagName], color: 'var(--w-sig)' },
	{ tag: [t.string, t.special(t.string), t.regexp, t.attributeValue], color: 'var(--w-ok)' },
	{ tag: [t.function(t.variableName), t.function(t.propertyName), t.typeName, t.className, t.standard(t.name)], color: 'var(--w-info)' },
	{ tag: [t.number, t.bool, t.null, t.atom], color: 'var(--w-warn)' },
	{ tag: [t.punctuation, t.bracket, t.operator], color: 'var(--w-mute)' },
	{ tag: t.heading, color: 'var(--w-text)', fontWeight: '600' },
	{ tag: [t.link, t.url], color: 'var(--w-accent)', textDecoration: 'underline' },
	{ tag: t.emphasis, fontStyle: 'italic' },
	{ tag: t.strong, fontWeight: '600' },
	{ tag: t.invalid, color: 'var(--w-danger)' }
]);

export const codeTheme: Extension = [surface, syntaxHighlighting(words)];
