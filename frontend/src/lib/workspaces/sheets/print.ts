/**
 * A sheet on paper, or as a PDF: both go through the browser's own print window. The page the person works on
 * is made for a screen: it holds only the rows in sight and cuts off what is wider than its cell. So a copy
 * for paper is made next to it, with every used row, in which no number and no word is cut off.
 *
 * How the columns fit on the paper is worked out here without a page and has tests; `putOnPaper` only draws it.
 */
import { styleSheet } from '../../styleNonce';
import type { RangeBounds } from './gridNav';
import { numberWidth, type CellStyle } from './model';

export interface PaperCell { text: string; number?: boolean; look?: CellStyle; /** A result of a file that is no longer up to date. */ old?: boolean }
/** Rows and columns as they are seen, from the first to the last one in use. */
export interface Paper { rows: (PaperCell | undefined)[][]; widths: number[]; joined: RangeBounds[] }
export interface PagePlan {
	wide: boolean;
	/** How much smaller than on the screen. */
	scale: number;
	/** The columns of each stretch of pages, side by side when they don't all fit on one. */
	parts: number[][];
	widths: number[];
}
export interface Printed { cell: PaperCell | undefined; across: number; down: number }

/** What fits between the margins of both A4 and Letter, in the pixels of the screen. */
const UPRIGHT = 700, WIDE = 970;
/** Below this nobody can read it any more: then the columns go over several pages. */
const SMALLEST = 0.6, SPLIT = 0.75;
export const MOST_PRINTED = 100_000;

export function planPages(paper: Paper): PagePlan {
	const widths = [...paper.widths];
	paper.rows.forEach((row, r) => {
		const wide = paper.joined.filter((one) => one.c1 > one.c0 && r >= one.r0 && r <= one.r1);
		row.forEach((cell, c) => { if (cell?.number && !wide.some((one) => c >= one.c0 && c <= one.c1)) widths[c] = Math.max(widths[c], numberWidth(cell.text)); });
	});
	const all = widths.reduce((sum, width) => sum + width, 0), every = widths.map((_, c) => c);
	if (UPRIGHT / all >= 0.85) return { wide: false, scale: Math.min(1, UPRIGHT / all), parts: [every], widths };
	if (WIDE / all >= SMALLEST) return { wide: true, scale: Math.min(1, WIDE / all), parts: [every], widths };
	// The first column usually says what the row is, so it stands in front on every page.
	const room = WIDE / SPLIT, names = widths[0] <= room / 3 ? widths[0] : 0, parts: number[][] = [];
	let part: number[] = [], used = 0;
	for (const c of every) {
		if (part.length && used + widths[c] > room) {
			parts.push(part);
			part = names ? [0] : [];
			used = names;
		}
		part.push(c);
		used += widths[c];
	}
	parts.push(part);
	return { wide: true, scale: SPLIT, parts, widths };
}

const isBare = (cell: PaperCell | undefined) => !cell || (!cell.text && !cell.look?.fill && !cell.look?.border);
/** About how wide a text is on one line. */
const lineWidth = ({ text, look }: PaperCell) => Math.max(...text.split('\n').map((line) => [...line].length)) * (look?.bold ? 8 : 7.2) + 16;

/** The cells of one row in one stretch of columns. A long text runs on over the empty cells next to it. */
export function printedRow(paper: Paper, plan: PagePlan, part: number[], r: number): Printed[] {
	const row = paper.rows[r], found: Printed[] = [], here = paper.joined.filter((one) => r >= one.r0 && r <= one.r1), joinedAt = (c: number) => here.find((one) => c >= one.c0 && c <= one.c1);
	for (let i = 0; i < part.length;) {
		const c = part[i], whole = joinedAt(c);
		let across = 1;
		if (whole) {
			while (i + across < part.length && part[i + across] <= whole.c1) across++;
			if (r === whole.r0) found.push({ cell: paper.rows[whole.r0][whole.c0], across, down: Math.min(whole.r1, paper.rows.length - 1) - whole.r0 + 1 });
		} else {
			const cell = row[c];
			if (cell?.text && !cell.number && !cell.look?.wrap && (cell.look?.align ?? 'left') === 'left') {
				let width = plan.widths[c];
				const needed = lineWidth(cell);
				while (width < needed && part[i + across] === c + across && isBare(row[c + across]) && !joinedAt(c + across)) width += plan.widths[c + across++];
			}
			found.push({ cell, across, down: 1 });
		}
		i += across;
	}
	return found;
}

/** Whether the first row names the columns: then it stands on top of every page. */
export function hasTitles(paper: Paper): boolean {
	const [first, ...rest] = paper.rows;
	if (!first || paper.joined.some((one) => one.r0 === 0 && one.r1 > 0)) return false;
	const named = first.flatMap((cell, c) => (cell?.text ? [c] : []));
	return named.length > 1 && named.every((c) => !first[c]!.number) && named.some((c) => rest.some((row) => row[c]?.number));
}

function draw(tag: 'td' | 'th', { cell, across, down }: Printed, scale: number): HTMLElement {
	const node = document.createElement(tag) as HTMLTableCellElement, look = cell?.look ?? {};
	if (across > 1) node.colSpan = across;
	if (down > 1) node.rowSpan = down;
	node.textContent = cell?.text ?? '';
	node.style.padding = `${3 * scale}px ${6 * scale}px`;
	node.style.fontWeight = look.bold ? '700' : '400';
	node.style.textAlign = look.align ?? (cell?.number ? 'right' : 'left');
	if (look.italic) node.style.fontStyle = 'italic';
	if (look.underline) node.style.textDecoration = 'underline';
	if (look.fill) node.style.backgroundColor = look.fill;
	if (look.color || look.fill) node.style.color = look.color ?? '#172326';
	if (cell?.number) node.classList.add('num');
	if (look.border) node.classList.add('bordered');
	if (cell?.old) node.classList.add('old');
	return node;
}

const PAGE = 'sheet-print-page';
export function clearPaper(): void {
	document.querySelectorAll('body > .sheet-print').forEach((node) => node.remove());
	document.getElementById(PAGE)?.remove();
}
/** Puts the copy for paper next to the page. Nobody sees it on the screen; `sheets.css` shows only this one on paper. */
export function putOnPaper(paper: Paper, charts: Element[]): void {
	clearPaper();
	const plan = planPages(paper), { scale } = plan, titles = hasTitles(paper), holder = document.createElement('div');
	holder.className = 'sheet-print';
	holder.setAttribute('aria-hidden', 'true');
	for (const part of paper.rows.length ? plan.parts : []) {
		const table = document.createElement('table'), columns = document.createElement('colgroup'), head = document.createElement('thead'), body = document.createElement('tbody');
		table.style.width = `${part.reduce((sum, c) => sum + plan.widths[c], 0) * scale}px`;
		table.style.fontSize = `${13 * scale}px`;
		for (const c of part) {
			const column = document.createElement('col');
			column.style.width = `${plan.widths[c] * scale}px`;
			columns.append(column);
		}
		paper.rows.forEach((_, r) => {
			const line = document.createElement('tr'), title = titles && r === 0;
			line.style.height = `${24 * scale}px`;
			line.append(...printedRow(paper, plan, part, r).map((one) => draw(title ? 'th' : 'td', one, scale)));
			(title ? head : body).append(line);
		});
		table.append(columns, ...(titles ? [head] : []), body);
		holder.append(table);
	}
	for (const chart of charts) {
		const copy = chart.cloneNode(true) as Element, name = copy.querySelector('.sheet-chart__toggle')?.textContent?.trim() ?? '', caption = document.createElement('p');
		caption.className = 'sheet-print__caption';
		caption.textContent = [name, copy.querySelector('.sheet-chart__note')?.textContent?.trim()].filter(Boolean).join(' · ');
		copy.querySelector('.sheet-chart__head')?.replaceWith(caption);
		holder.append(copy);
	}
	document.body.append(holder);
	// The browser takes the direction of the paper only from a style sheet.
	styleSheet(PAGE).textContent = `@page{size:${plan.wide ? 'landscape' : 'portrait'};margin:10mm}`;
}
