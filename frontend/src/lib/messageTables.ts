/**
 * Markdown tables in chat: where one stands in a message, and how it reads where no table can be
 * drawn. Nothing heavy is imported, so previews and the message list can use it before the renderer
 * is loaded. Flow maps are handled the same way: named in a preview, not counted as words to read.
 */
import { get } from 'svelte/store';
import { _ } from './i18n';
import { flowsAsWords, outsideFlows } from './flow/fences';
import { outsidePolls, pollsAsWords } from './polls/block';

const pollPreview = (question: string) => {
	try {
		const say = get(_);
		if (typeof say === 'function') return say('poll.preview', { values: { question } });
	} catch { /* Tests and the first paint may have no language yet. */ }
	return `Poll: ${question}`;
};

/** The line under the headings, such as `| --- | :-: |`. It holds at least one pipe. */
const DELIMITER = /^ {0,3}\|?(?: *:?-+:? *\|)+(?: *:?-+:? *)?$/;
const PIPE = /(?<!\\)\|/;

/** The cells of one line, as they were written. */
export function tableCells(line: string): string[] {
	const cells = line.trim().split(PIPE);
	if (cells.length > 1 && !cells[0].trim()) cells.shift();
	if (cells.length > 1 && !cells[cells.length - 1].trim()) cells.pop();
	return cells.map((cell) => cell.trim());
}

export interface FoundTable {
	/** Where the table ends, behind its last line break. */
	end: number;
	columns: number;
	/** Its lines under the headings. */
	rows: number;
	/** The pipes in it. A row may leave cells out; those are drawn, though nobody wrote them. */
	pipes: number;
}

/**
 * The table that begins at `at`, the start of a line. In chat a line without a pipe ends it, so
 * words written right under a table stay words.
 */
export function readTable(text: string, at = 0): FoundTable | null {
	const headEnd = text.indexOf('\n', at);
	if (headEnd < 0) return null;
	const head = text.slice(at, headEnd);
	if (!PIPE.test(head)) return null;
	const nextEnd = text.indexOf('\n', headEnd + 1);
	const under = text.slice(headEnd + 1, nextEnd < 0 ? undefined : nextEnd);
	if (!DELIMITER.test(under)) return null;
	const columns = tableCells(under).length;
	if (tableCells(head).length !== columns) return null;
	const pipesIn = (line: string) => line.split('|').length - 1;
	let pipes = pipesIn(head) + pipesIn(under), rows = 0, end = nextEnd < 0 ? text.length : nextEnd + 1;
	while (end < text.length) {
		const stop = text.indexOf('\n', end);
		const line = text.slice(end, stop < 0 ? undefined : stop);
		if (!PIPE.test(line)) break;
		pipes += pipesIn(line);
		rows += 1;
		end = stop < 0 ? text.length : stop + 1;
	}
	return { end, columns, rows, pipes };
}

/** `text` with every table in it put through `change`. */
function mapTables(text: string, change: (table: string) => string): string {
	if (!text.includes('|')) return text;
	let out = '';
	for (let at = 0; at < text.length;) {
		const table = readTable(text, at);
		const stop = text.indexOf('\n', at);
		const end = table?.end ?? (stop < 0 ? text.length : stop + 1);
		out += table ? change(text.slice(at, end)) : text.slice(at, end);
		at = end;
	}
	return out;
}

/** For one-line previews: `Day · Gathering` in place of pipes and dashes, and a flow map by its title. */
export function tablesAsText(text: string): string {
	return mapTables(pollsAsWords(flowsAsWords(text), pollPreview), (table) => {
		const lines = table.split('\n');
		lines.splice(1, 1);
		return lines.map((line) => (line ? tableCells(line).filter(Boolean).join(' · ').replace(/\\\|/g, '|') : line)).join('\n');
	});
}

/** The words around tables and flow maps. Those are looked at, not read, so they do not make a message long. */
export function outsideTables(text: string): string {
	return mapTables(outsidePolls(outsideFlows(text)), () => '\n');
}
