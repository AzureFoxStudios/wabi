export type SnapZone =
	| 'left'
	| 'right'
	| 'top'
	| 'bottom'
	| 'top-left'
	| 'top-right'
	| 'bottom-left'
	| 'bottom-right'
	| 'maximize';

export interface Rect {
	x: number;
	y: number;
	width: number;
	height: number;
}

/** A companion panel lifted out of the dock into a window of its own over the page. */
export interface FloatingPanel {
	/** The workspace panel's id (`users`, `notes`, `channel:<id>`). One window per panel. */
	id: string;
	rect: Rect;
	/** Stacking order; the highest is in front. */
	z: number;
	/** Set while it fills a part of the window; `restore` is the size it goes back to. */
	snapped?: SnapZone;
	restore?: Rect;
}

/** Where a panel being dragged will land: the outline drawn while the pointer is over a target. */
export interface DropTarget {
	rect: Rect;
	kind: 'snap' | 'dock';
}
