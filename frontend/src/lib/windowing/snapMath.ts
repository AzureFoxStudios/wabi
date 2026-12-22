import type { Rect, SnapZone } from './types';

const SNAP_THRESHOLD = 32;

export function getSnapZone(pointerX: number, pointerY: number, viewport: Rect, threshold = SNAP_THRESHOLD): SnapZone | null {
  const { x: vpX, y: vpY, width: vpW, height: vpH } = viewport;
  const rightEdge = vpX + vpW;
  const bottomEdge = vpY + vpH;

  const nearTop = pointerY - vpY <= threshold;
  const nearBottom = bottomEdge - pointerY <= threshold;
  const nearLeft = pointerX - vpX <= threshold;
  const nearRight = rightEdge - pointerX <= threshold;

  if (nearTop) {
    if (nearLeft) return 'top-left';
    if (nearRight) return 'top-right';
    return 'maximize';
  }

  if (nearBottom) {
    if (nearLeft) return 'bottom-left';
    if (nearRight) return 'bottom-right';
    return 'bottom';
  }

  if (nearLeft) return 'left';
  if (nearRight) return 'right';

  return null;
}

export function getSnapRect(zone: SnapZone, viewport: Rect): Rect {
  const { x: vpX, y: vpY, width: vpW, height: vpH } = viewport;
  const halfW = Math.floor(vpW / 2);
  const halfH = Math.floor(vpH / 2);

  switch (zone) {
    case 'left':
      return { x: vpX, y: vpY, width: halfW, height: vpH };
    case 'right':
      return { x: vpX + halfW, y: vpY, width: halfW, height: vpH };
    case 'top':
      return { x: vpX, y: vpY, width: vpW, height: halfH };
    case 'bottom':
      return { x: vpX, y: vpY + halfH, width: vpW, height: halfH };
    case 'top-left':
      return { x: vpX, y: vpY, width: halfW, height: halfH };
    case 'top-right':
      return { x: vpX + halfW, y: vpY, width: halfW, height: halfH };
    case 'bottom-left':
      return { x: vpX, y: vpY + halfH, width: halfW, height: halfH };
    case 'bottom-right':
      return { x: vpX + halfW, y: vpY + halfH, width: halfW, height: halfH };
    case 'maximize':
      return { x: vpX, y: vpY, width: vpW, height: vpH };
    default:
      return { x: vpX, y: vpY, width: vpW, height: vpH };
  }
}

/** The smallest a floating panel gets, and so the least of it that always stays reachable. */
export const MIN_PANEL_WIDTH = 280;
export const MIN_PANEL_HEIGHT = 200;

export function clampRectToViewport(rect: Rect, viewport: Rect, minWidth = MIN_PANEL_WIDTH, minHeight = MIN_PANEL_HEIGHT): Rect {
	const { x: vpX, y: vpY, width: vpW, height: vpH } = viewport;
	const maxX = vpX + vpW - minWidth;
	const maxY = vpY + vpH - minHeight;

	return {
		x: Math.max(vpX, Math.min(rect.x, maxX)),
		y: Math.max(vpY, Math.min(rect.y, maxY)),
		width: Math.max(minWidth, Math.min(rect.width, vpW)),
		height: Math.max(minHeight, Math.min(rect.height, vpH))
	};
}

/** Bring a rect wholly inside the area, shrinking it only when the area is smaller than it is. */
export function fitRect(rect: Rect, area: Rect): Rect {
	const width = Math.max(MIN_PANEL_WIDTH, Math.min(rect.width, area.width));
	const height = Math.max(MIN_PANEL_HEIGHT, Math.min(rect.height, area.height));
	return {
		x: Math.max(area.x, Math.min(rect.x, area.x + area.width - width)),
		y: Math.max(area.y, Math.min(rect.y, area.y + area.height - height)),
		width,
		height
	};
}

export type ResizeEdge = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw';

/** Drag one edge or corner. The opposite side stays where it is, also at the smallest size. */
export function resizeRect(start: Rect, edge: ResizeEdge, dx: number, dy: number, area: Rect): Rect {
	let { x, y, width, height } = start;
	const right = start.x + start.width;
	const bottom = start.y + start.height;
	if (edge.includes('e')) width = Math.min(start.width + dx, area.x + area.width - start.x);
	if (edge.includes('s')) height = Math.min(start.height + dy, area.y + area.height - start.y);
	if (edge.includes('w')) {
		x = Math.max(area.x, Math.min(start.x + dx, right - MIN_PANEL_WIDTH));
		width = right - x;
	}
	if (edge.includes('n')) {
		y = Math.max(area.y, Math.min(start.y + dy, bottom - MIN_PANEL_HEIGHT));
		height = bottom - y;
	}
	return { x, y, width: Math.max(MIN_PANEL_WIDTH, width), height: Math.max(MIN_PANEL_HEIGHT, height) };
}

/** Where a panel opens when it was not dragged there: companion-sized, stepped so none hides another. */
export function createDefaultRect(viewport: Rect, index = 0): Rect {
	const width = Math.min(380, viewport.width);
	const height = Math.min(560, Math.floor(viewport.height * 0.7));
	const step = (index % 6) * 28;
	return fitRect(
		{
			x: viewport.x + viewport.width - width - 48 - step,
			y: viewport.y + Math.floor((viewport.height - height) / 3) + step,
			width,
			height
		},
		viewport
	);
}
