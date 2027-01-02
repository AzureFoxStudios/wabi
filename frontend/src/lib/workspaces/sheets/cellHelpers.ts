/**
 * Small pure rules behind Excel-style shortcuts and hints in the grid: what an error means, what
 * Ctrl+; writes, and which cells Alt+= adds up.
 */
import type { Pos } from './gridNav';

const ERROR_HINTS: Record<string, string> = {
	'#REF!': 'office.sheets.error_ref',
	'#CYCLE!': 'office.sheets.error_cycle',
	'#DIV/0!': 'office.sheets.error_zero',
	'#VALUE!': 'office.sheets.error_value',
	'#NAME?': 'office.sheets.error_name',
	'#N/A': 'office.sheets.error_na',
	'#NUM!': 'office.sheets.error_num',
	'#ARGS!': 'office.sheets.error_args',
	'#PARSE!': 'office.sheets.error_parse',
	'#UNSUPPORTED!': 'office.sheets.error_unsupported',
	'#LIMIT!': 'office.sheets.error_limit',
	'#SPILL!': 'office.sheets.error_spill',
	'#CALC!': 'office.sheets.error_calc',
	'#CONFLICT!': 'office.sheets.error_conflict',
	'#DATE!': 'office.sheets.error_date'
};

/** The name of the sentence that explains an error shown in a cell, or null when the text is not an error. */
export function explainError(shown: string): string | null {
	const code = shown.trim().split(/\s/)[0];
	return ERROR_HINTS[code] ?? null;
}

/** The Excel serial number for a calendar day (1 = 1900-01-01 as Excel counts, 25569 = 1970-01-01). */
export function excelSerial(date: Date): number {
	return Math.floor(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86_400_000) + 25_569;
}

export interface SumRange { from: Pos; to: Pos }

/**
 * Alt+=. The run of numbers directly above the cell, or, when there is none above, directly to its
 * left. A cell that is not a number ends the run, so a heading above a column is never summed.
 */
export function autoSumRange(isNumber: (cell: Pos) => boolean, at: Pos): SumRange | null {
	let r = at.r - 1;
	while (r >= 0 && isNumber({ r, c: at.c })) r--;
	if (r < at.r - 1) return { from: { r: r + 1, c: at.c }, to: { r: at.r - 1, c: at.c } };
	let c = at.c - 1;
	while (c >= 0 && isNumber({ r: at.r, c })) c--;
	if (c < at.c - 1) return { from: { r: at.r, c: c + 1 }, to: { r: at.r, c: at.c - 1 } };
	return null;
}
