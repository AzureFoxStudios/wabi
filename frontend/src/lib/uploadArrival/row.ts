/** One row of pictures of the same height: how wide each is, and how many fit before "+N". */

export interface Row {
	/** Widths of the files shown, in order. */
	widths: number[];
	/** Files that are not shown one by one; 0 when all of them are. */
	more: number;
	/** Width of the "+N" tile. */
	moreWidth: number;
}

/** Very wide and very tall pictures are cropped, so that no single one takes the row or becomes a sliver. */
const NARROWEST = 0.72, WIDEST = 1.6;

export function fitRow(shapes: readonly number[], room: number, height: number, gap: number): Row {
	const natural = shapes.map((shape) => Math.min(WIDEST, Math.max(NARROWEST, shape || 1)) * height);
	const least = NARROWEST * height, moreWidth = Math.round(height * 0.56);
	const squeezed = (widths: number[], space: number) => {
		const free = space - gap * (widths.length - 1) - least * widths.length;
		const wish = widths.reduce((sum, width) => sum + width - least, 0);
		const part = wish > free ? Math.max(0, free) / Math.max(1, wish) : 1;
		return widths.map((width) => Math.floor(least + (width - least) * part));
	};
	const fits = (count: number, space: number) => count * least + (count - 1) * gap <= space;
	if (fits(natural.length, room)) return { widths: squeezed(natural, room), more: 0, moreWidth };
	const space = room - moreWidth - gap;
	let shown = natural.length - 1;
	while (shown > 1 && !fits(shown, space)) shown -= 1;
	return { widths: squeezed(natural.slice(0, shown), space).map((width) => Math.min(width, Math.max(24, Math.floor(space)))), more: natural.length - shown, moreWidth };
}
