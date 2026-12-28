/**
 * A table copied from a web page, Google Sheets, Excel or Word becomes a Markdown table when it is
 * pasted in a message box, so everybody sees a table. Everything else pastes as it always did.
 *
 * Ctrl Z, or "Use plain text" in the note that says so, brings back the plain text. Ctrl Shift V
 * pastes plain text at once.
 */
import { get } from 'svelte/store';
import { _ } from '$lib/i18n';
import { convertHtml, markdownTable, plainCell, priceRow } from './editor/htmlMarkdown';
import { outsideTables } from './messageTables';
import { toast, type ToastHandle } from './toast';

/** Lines and cells of tab-separated text. A spreadsheet puts a cell with a line break or a tab in quotes. */
export function tabRows(text: string): string[][] {
	const rows: string[][] = [[]];
	const cell = /(?:"((?:[^"]|"")*)"(?=[\t\n]|$)|([^\t\n]*))([\t\n]|$)/y;
	const source = text.replace(/\r\n?/g, '\n').replace(/\n+$/, '');
	for (;;) {
		const found = cell.exec(source)!;
		rows[rows.length - 1].push(found[1]?.replace(/""/g, '"') ?? found[2]);
		if (!found[3]) return rows;
		if (found[3] === '\n') rows.push([]);
	}
}

/** Rows of cells, or null when the tabs are more likely those of code or of a list. */
function tabTable(text: string): string[][] | null {
	if (!text.includes('\t') || text.length > 40_000 || /[{};] *(?=[\t\n]|$)/.test(text)) return null;
	const rows = tabRows(text);
	const width = rows[0].length;
	if (rows.length < 2 || width < 2 || rows.some((row) => row.length !== width)) return null;
	return rows.filter((row) => row[0].trim()).length * 2 > rows.length ? rows : null;
}

/** What was copied, as text with Markdown tables in it; null when it holds no table. */
export function tableFromClipboard(html: string, text: string): string | null {
	if (/<table[\s>]/i.test(html)) {
		const converted = convertHtml(html, { message: true });
		return converted?.tables ? converted.markdown : null;
	}
	// An app that gives markup without a table, such as a code editor, says that it is none.
	if (html || outsideTables(text) !== text) return null;
	const rows = tabTable(text);
	return rows && markdownTable(rows.map((row) => priceRow(row.map(plainCell))));
}

/** `table` at a place in `value`, with the empty lines around it that keep other words out of it. */
export function placeTable(value: string, start: number, end: number, table: string): string {
	const before = value.slice(0, start), after = value.slice(end);
	const lead = !before.trim() || before.endsWith('\n\n') ? '' : before.endsWith('\n') ? '\n' : '\n\n';
	const trail = !after.trim() || after.startsWith('\n\n') ? '' : after.startsWith('\n') ? '\n' : '\n\n';
	return lead + table + trail;
}

/** Types over a part of the field, so that Ctrl Z takes it back; without that where a browser cannot. */
function type(field: HTMLTextAreaElement, start: number, end: number, text: string): void {
	const wanted = field.value.slice(0, start) + text + field.value.slice(end);
	field.focus();
	field.setSelectionRange(start, end);
	if (document.execCommand('insertText', false, text) && field.value === wanted) return;
	field.value = wanted;
	field.setSelectionRange(start + text.length, start + text.length);
	field.dispatchEvent(new Event('input', { bubbles: true }));
}

let plainUntil = 0;
/** The note about the last table. A newer one takes its place at once. */
let note: ToastHandle | undefined;
if (typeof window !== 'undefined') {
	window.addEventListener('keydown', (event) => {
		if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === 'v') plainUntil = Date.now() + 1500;
	}, true);
}

/** For `onpaste` of a text field. True when a table went in, and nothing else is left to do. */
export function pasteTable(event: ClipboardEvent): boolean {
	const field = event.currentTarget;
	const data = event.clipboardData;
	if (Date.now() < plainUntil) {
		plainUntil = 0;
		return false;
	}
	if (!data || !(field instanceof HTMLTextAreaElement) || field.readOnly || field.disabled) return false;
	const { value, selectionStart: start, selectionEnd: end } = field;
	// Inside a code block everything stays as it was copied.
	if ((value.slice(0, start).split('```').length - 1) % 2) return false;
	const plain = data.getData('text/plain').replace(/\r\n?/g, '\n').replace(/\n+$/, '');
	const table = tableFromClipboard(data.getData('text/html'), plain);
	if (!table) return false;
	const placed = placeTable(value, start, end, table);
	const room = field.maxLength < 0 ? Infinity : field.maxLength - (value.length - (end - start));
	if (Math.max(placed.length, plain.length) > room) return false;
	event.preventDefault();
	// The plain text goes in first, so one Ctrl Z brings it back.
	if (plain) type(field, start, end, plain);
	// The box may have changed a word meanwhile (`:joy:` turns into 😂), so the end is counted from behind.
	const behind = value.length - end;
	type(field, start, field.value.length - behind, placed);
	const pasted = field.value.slice(start, field.value.length - behind);
	note?.dismiss();
	note = toast(get(_)('table_paste.done'), plain ? {
		action: get(_)('table_paste.plain'),
		onAction: () => { if (field.isConnected && field.value.startsWith(pasted, start)) type(field, start, start + pasted.length, plain); },
		timeout: 8000
	} : {});
	return true;
}
