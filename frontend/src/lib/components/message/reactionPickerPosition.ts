export interface PickerPoint { x: number; y: number }
export interface PickerSize { width: number; height: number }

/** Space kept between the picker and the window edge, and between the picker and the click. */
export const PICKER_EDGE = 8;
export const PICKER_GAP = 14;

/**
 * Where the reaction picker goes for a click: above the click, else below, else beside it, and
 * always fully inside the window. When no side has room it covers the click rather than being cut off.
 */
export function reactionPickerPosition(click: PickerPoint, picker: PickerSize, view: PickerSize): { left: number; top: number } {
	const clamp = (value: number, max: number) => Math.max(PICKER_EDGE, Math.min(value, max));
	const maxLeft = view.width - picker.width - PICKER_EDGE;
	const maxTop = view.height - picker.height - PICKER_EDGE;
	const alongLeft = clamp(click.x - picker.width / 2, maxLeft);
	const alongTop = clamp(click.y - picker.height / 2, maxTop);

	const above = click.y - PICKER_GAP - picker.height;
	if (above >= PICKER_EDGE) return { left: alongLeft, top: above };
	const below = click.y + PICKER_GAP;
	if (below <= maxTop) return { left: alongLeft, top: below };
	const before = click.x - PICKER_GAP - picker.width;
	if (before >= PICKER_EDGE) return { left: before, top: alongTop };
	const after = click.x + PICKER_GAP;
	if (after <= maxLeft) return { left: after, top: alongTop };
	return { left: alongLeft, top: alongTop };
}
