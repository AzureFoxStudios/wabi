/**
 * References in the formulas of a file, found in the text without disturbing what only looks like one:
 * "Q1" in quotes, a sheet called Q1, a column of a table called Q1, the function LOG10.
 */
import { columnIndex, columnName } from './formula';

const WORD = String.raw`[\p{L}_\\][\p{L}\p{M}\p{N}_.?\\]*`, CELL = String.raw`\$?[A-Z]{1,3}\$?[1-9]\d{0,6}`;
/** Texts and brackets; then a sheet (1) and a place (2); then every other name and number; then the signs between arguments (3). */
const PARTS = new RegExp(String.raw`"(?:[^"]|"")*"|\[(?:'.|\[(?:'.|[^\]'])*\]|[^[\]'])*\]`
	+ String.raw`|((?:'(?:[^']|'')+'|${WORD}(?::${WORD})?)!)?(${CELL}(?::${CELL})?|\$?[A-Z]{1,3}:\$?[A-Z]{1,3}|\$?[1-9]\d{0,6}:\$?[1-9]\d{0,6})(?![\p{L}\p{M}\p{N}_.(!])`
	+ String.raw`|'(?:[^']|'')*'!?|${WORD}!?|\d+(?:\.\d*)?(?:E[+-]?\d+)?|([,;])`, 'gu');
const COLUMNS = 16_384, ROWS = 1_048_576;
const around = (index: number, length: number) => ((index % length) + length) % length;

/** A formula that was filled down or across. The file says it once and names the cells it is for; it means the cells beside each of them. */
export function filledTo(formula: string, down: number, across: number): string {
	return formula.replace(PARTS, (all, sheet: string | undefined, place: string | undefined) => (place === undefined ? all : (sheet ?? '') + place.split(':').map((half) => {
		const [, fixedColumn = '', column, fixedRow = '', row] = /^(?:(\$?)([A-Z]+))?(?:(\$?)(\d+))?$/.exec(half)!;
		return (column ? fixedColumn + (fixedColumn ? column : columnName(around(columnIndex(column) + across, COLUMNS))) : '') + (row ? fixedRow + (fixedRow ? row : around(Number(row) - 1 + down, ROWS) + 1) : '');
	}).join(':')));
}

/** A formula the way OpenDocument writes it: SUM([$'Data'.A1:.B3];2). */
export function openFormula(formula: string): string {
	return formula.replace(PARTS, (all, sheet: string | undefined, place: string | undefined, sign: string | undefined) => {
		if (sign) return sign === ',' ? ';' : '|';
		if (place === undefined) return all;
		// Every program reads whole columns when they are written down to the last row.
		const columns = /^(\$?[A-Z]+):(\$?[A-Z]+)$/.exec(place), [from, to] = columns ? [`${columns[1]}$1`, `${columns[2]}$${ROWS}`] : place.split(':');
		return `[${sheet ? `$${sheet.slice(0, -1)}` : ''}.${from}${to ? `:.${to}` : ''}]`;
	});
}
const NAME = String.raw`(?:\$?('(?:[^']|'')+'|[^\]\[.:'$]+))?`, PLACE = String.raw`(\$?[A-Z]{1,3}\$?\d+|\$?[A-Z]{1,3}|\$?\d+)`;
const REFERENCE = new RegExp(String.raw`\[${NAME}\.${PLACE}(?::${NAME}\.${PLACE})?\]`, 'g');
/** [.C$7] and [Costs.$A$1:.B$9] as this app reads them. */
export function plainReferences(formula: string): string {
	return formula.replace(REFERENCE, (all, sheet: string | undefined, from: string, other: string | undefined, to: string | undefined) => {
		if (other && other !== sheet) return all;
		// LibreOffice writes A:A down to its last row.
		const whole = to && /^(\$?[A-Z]+)\$?1:(\$?[A-Z]+)\$?1048576$/.exec(`${from}:${to}`), place = whole ? `${whole[1]}:${whole[2]}` : to ? `${from}:${to}` : from;
		return `${sheet ? `${sheet.startsWith("'") ? sheet : `'${sheet}'`}!` : ''}${place}`;
	});
}
/** A formula of an OpenDocument file as this app reads it. */
export function fromOpenFormula(formula: string): string {
	return formula.replace(/^(?:of|oooc|msoxl):/, '').replace(/^=+/, '').replace(/"(?:[^"]|"")*"|\[(?:'(?:[^']|'')*'(?!')|[^\]'])*\]|COM\.MICROSOFT\.|[;~|]/g, (part) => {
		if (part.startsWith('"')) return part;
		if (part.startsWith('[')) return /#REF!/.test(part) ? '#REF!' : plainReferences(part);
		return part === '|' ? ';' : part.length > 1 ? '' : ',';
	});
}
