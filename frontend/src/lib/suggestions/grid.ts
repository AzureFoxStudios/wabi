import { suggestionKey, type SuggestionAction } from './navigation';

/** Keep at most a viewport and two spare rows on either side. Heights include the row gap. */
export function gridWindow(total: number, columns: number, pitch: number, scroll: number, height: number) {
	const rows = Math.ceil(total / columns);
	const count = Math.max(1, Math.ceil(height / pitch) + 1);
	const first = Math.max(0, Math.min(Math.floor(scroll / pitch), rows - count) - 2);
	const last = Math.min(rows, first + count + 4);
	return {
		start: first * columns, end: Math.min(total, last * columns),
		before: first * pitch, after: Math.max(0, rows - last) * pitch
	};
}

export function gridKey(event: KeyboardEvent, count: number, current: number, columns: number, editing: boolean): SuggestionAction {
	const action = suggestionKey(event, count, current, editing);
	if (!count || event.defaultPrevented || event.isComposing || event.keyCode === 229 ||
		event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return action;
	if (event.key === 'ArrowLeft' && !editing) return { move: (current - 1 + count) % count };
	if (event.key === 'ArrowRight' && !editing) return { move: (current + 1) % count };
	if (event.key === 'ArrowUp') return { move: current < columns ? count - 1 : current - columns };
	if (event.key === 'ArrowDown') return { move: current < 0 || current === count - 1 ? 0 : Math.min(count - 1, current + columns) };
	if (event.key === 'PageDown') return { move: Math.min(count - 1, current + 3 * columns) };
	if (event.key === 'PageUp') return { move: Math.max(0, current - 3 * columns) };
	if (!editing && event.key === 'Home') return { move: 0 };
	if (!editing && event.key === 'End') return { move: count - 1 };
	return action;
}

/** A named group takes one full-width row, followed by its own (possibly
 * incomplete) rows of cells. Only section boundaries are stored. */
export interface GridGroup {
	id: string;
	label: string;
	count: number;
}
export interface GridSection extends GridGroup {
	first: number;
	top: number;
	cells: number;
	bottom: number;
}

export function gridSections(groups: GridGroup[], total: number, columns: number) {
	let top = 0, first = 0;
	const sections: GridSection[] = [];
	for (const group of groups.length ? groups : [{ id: '', label: '', count: total }]) {
		if (!group.count) continue;
		const cells = top + Number(Boolean(group.id));
		const bottom = cells + Math.ceil(group.count / columns);
		sections.push({ ...group, top, cells, bottom, first });
		first += group.count;
		top = bottom;
	}
	return sections;
}

export function gridRow(sections: GridSection[], index: number, columns: number) {
	const group = sections.find(group => group.first + group.count > index);
	return group ? group.cells + Math.floor((index - group.first) / columns) : 0;
}

/** Skip headings, keeping the column, even across a short final row. */
export function verticalCell(sections: GridSection[], current: number, columns: number, direction: -1 | 1) {
	const index = sections.findIndex(s => s.first + s.count > current);
	const here = sections[index];
	if (!here || current < 0) return direction > 0 ? 0 : lastCell(sections.at(-1));
	const row = gridRow(sections, current, columns) + direction;
	const column = (current - here.first) % columns;
	if (row < here.cells) {
		const previous = sections[index - 1];
		if (!previous) return lastCell(sections.at(-1));
		return Math.min(lastCell(previous), previous.first + (previous.bottom - previous.cells - 1) * columns + column);
	}
	if (row >= here.bottom) {
		const next = sections[index + 1];
		return next ? Math.min(next.first + column, lastCell(next)) : 0;
	}
	return Math.min(lastCell(here), current + columns * direction);
}

function lastCell(section?: GridSection) {
	return section ? section.first + section.count - 1 : 0;
}

export function visibleGrid(sections: GridSection[], columns: number, pitch: number, scroll: number, height: number) {
	const rows = gridWindow(sections.at(-1)?.bottom ?? 0, 1, pitch, scroll, height);
	const entries: Array<{ key: string; at: number; section: GridSection; header: boolean }> = [];
	for (const section of sections) {
		if (section.bottom <= rows.start || section.top >= rows.end) continue;
		if (section.id && section.top >= rows.start) {
			entries.push({ key: section.id, at: section.first, section, header: true });
		}
		const start = Math.max(0, rows.start - section.cells) * columns;
		const end = Math.min(section.count, (rows.end - section.cells) * columns);
		for (let i = start; i < end; i++) {
			entries.push({ key: section.id + ':' + i, at: section.first + i, section, header: false });
		}
	}
	return { before: rows.before, after: rows.after, entries };
}
