/**
 * Where a row of a list can go, for the mouse, a finger and the arrow keys alike. `at` counts the rows
 * without the ones that are moved. A folder takes what stands in it along.
 */
export interface Slot { at: number; inside: boolean }
interface Row { kind?: string; inside?: boolean }

/** How many rows go along with this one, itself included. */
export function blockOf(rows: readonly Row[], from: number): number {
	let count = 1;
	if (rows[from]?.kind === 'folder') while (rows[from + count]?.inside) count++;
	return count;
}

/** Every place the row at `from` can stand in, from top to bottom. Its own is one of them. */
export function slotsFor(rows: readonly Row[], from: number): Slot[] {
	const block = blockOf(rows, from), moved = rows[from];
	const rest = [...rows.slice(0, from), ...rows.slice(from + block)];
	const slots: Slot[] = [];
	for (let at = 0; at <= rest.length; at++) {
		const above = rest[at - 1], below = rest[at];
		if (moved.kind !== 'folder' && above && (above.inside || above.kind === 'folder')) slots.push({ at, inside: true });
		if (!below?.inside) slots.push({ at, inside: false });
	}
	return slots;
}

/** The place under the pointer. `row` is the row it is over, `lower` says which half; beyond the end `row` is the number of rows. */
export function slotAt(rows: readonly Row[], from: number, row: number, lower: boolean): Slot {
	const block = blockOf(rows, from), slots = slotsFor(rows, from), here = slotNow(rows, from);
	if (row >= from && row < from + block) return here;
	const gap = (row > from ? row - block : row) + (lower ? 1 : 0);
	const fits = slots.filter((slot) => slot.at === gap);
	// Between the last room of a folder and what follows, the half decides: under the one, or above the other.
	if (fits.length) return lower ? fits[0] : fits[fits.length - 1];
	return slots.reduce((best, slot) => (Math.abs(slot.at - gap) < Math.abs(best.at - gap) ? slot : best), here);
}
export const slotNow = (rows: readonly Row[], from: number): Slot => ({ at: from, inside: rows[from]?.inside === true });

/** One place up or down, or nothing at the end of the list. */
export function slotBeside(rows: readonly Row[], from: number, by: 1 | -1): Slot | null {
	const slots = slotsFor(rows, from), now = slotNow(rows, from);
	return slots[slots.findIndex((slot) => slot.at === now.at && slot.inside === now.inside) + by] ?? null;
}

export function moved<T extends Row>(rows: readonly T[], from: number, to: Slot): T[] {
	const block = blockOf(rows, from), going = rows.slice(from, from + block);
	const rest = [...rows.slice(0, from), ...rows.slice(from + block)];
	if (going[0].inside !== undefined && going[0].inside !== to.inside) going[0] = { ...going[0], inside: to.inside };
	rest.splice(to.at, 0, ...going);
	return rest;
}
