/**
 * What of Wabi's stands over Discord right now. Discord's surface lies above the whole page, so the app leaves out of
 * it what this finds: menus, dialogs, calls, a panel that floats in. Asked by looking, not by a list, so that
 * something new over the stage never ends up hidden behind Discord.
 */
export type Box = [left: number, top: number, width: number, height: number];

/** Smaller than anything that is ever shown over the stage. */
const STEP = 20;

/** How opaque a CSS colour is. Browsers write it as `rgb()`, `rgba()` or `color(… / a)`. */
export function opacityOf(colour: string): number {
	if (!colour || colour === 'transparent') return 0;
	const last = /\/\s*([\d.]+)(%?)\s*\)$/.exec(colour) ?? /^(?:rgba|hsla)\((?:[^,]+,){3}\s*([\d.]+)(%?)\s*\)$/.exec(colour);
	return last ? Number(last[1]) / (last[2] ? 100 : 1) : 1;
}

function paints(part: Element, style: CSSStyleDeclaration): boolean {
	return opacityOf(style.backgroundColor) > 0.02 || style.backgroundImage !== 'none' || style.boxShadow !== 'none' || /^(IMG|VIDEO|CANVAS|svg)$/.test(part.tagName);
}

const inside = ([left, top, width, height]: Box, x: number, y: number) => x >= left && y >= top && x < left + width && y < top + height;

/** `dim` above 0: something lies over all of it and takes the clicks, like the dark behind a dialog. */
export function whatCovers(stage: Element, [left, top, width, height]: Box): { cuts: Box[]; dim: number } {
	const cuts: Box[] = [];
	let dim = 0;
	const looked = new Set<Element>();
	for (let y = top + STEP / 2; y < top + height; y += STEP) {
		for (let x = left + STEP / 2; x < left + width; x += STEP) {
			if (cuts.some((cut) => inside(cut, x, y))) continue;
			const hit = document.elementFromPoint(x, y);
			if (!hit || looked.has(hit) || stage.contains(hit) || hit.contains(stage)) continue;
			looked.add(hit);
			let shown: Box | null = null;
			let veil = 0;
			for (let part: Element | null = hit; part && !part.contains(stage); part = part.parentElement) {
				const at = part.getBoundingClientRect();
				const style = getComputedStyle(part);
				// The dark behind a `<dialog>` belongs to it and lies outside of its box.
				if (part === hit && hit.tagName === 'DIALOG' && !inside([at.left, at.top, at.width, at.height], x, y)) {
					veil = Math.max(veil, opacityOf(getComputedStyle(hit, '::backdrop').backgroundColor), 0.01);
					break;
				}
				const all = at.left <= left + 1 && at.top <= top + 1 && at.right >= left + width - 1 && at.bottom >= top + height - 1;
				const opaque = opacityOf(style.backgroundColor);
				if (all && opaque < 0.9) veil = Math.max(veil, opaque, part === hit ? 0.01 : 0);
				else if (paints(part, style) || (part === hit && !all)) shown = [at.left, at.top, at.width, at.height];
			}
			if (shown) cuts.push(shown);
			dim = Math.max(dim, veil);
		}
	}
	return { cuts, dim };
}
