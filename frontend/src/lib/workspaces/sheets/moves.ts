/** A cut and paste as the worker compares it (otherResults.ts): the workbook as it was and as it is right after. */
import type { Place } from './follow';
import type { WorkbookSnapshot } from './formula';

export interface Move { before: WorkbookSnapshot; after: WorkbookSnapshot; from: Place[]; to: Place[] }
export const hasFormulas = (book: WorkbookSnapshot) => book.sheets.some(({ cells }) => Object.values(cells).some((all) => all.some(({ expression }) => expression)));
