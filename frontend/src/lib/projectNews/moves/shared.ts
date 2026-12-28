/** What the three ways to arrive have in common. The nodes are those of Written.svelte and Pictures.svelte. */
import { ICONS, type IconName } from '$lib/components/ui/icons';
import type { Excerpt } from '../excerpt';
import { IN, OUT, SOFT, type Scene } from '../scene';
import { SHAPES, type Shape } from '../shapes';

export interface Moment {
	/** The post, page or picture. */
	host: HTMLElement;
	/** What stood there before an edit, as far as it was shown. */
	was: Excerpt | null;
	/** There was no reply yet, or no comment. */
	first: boolean;
	/** One of several edits in a row. */
	quick: boolean;
	/** The rows next to it, which may feel it land. */
	near: (Element | null | undefined)[];
}
type Move = (scene: Scene, moment: Moment) => Promise<unknown>;
export interface Moves {
	post: Move; page: Move; picture: Move;
	reply: Move; solved: Move; edit: Move; comment: Move;
	/** The arrow of a vote. */
	vote: (scene: Scene, arrow: Element, up: boolean) => Promise<unknown>;
	/** When the picture touches down, and with it its note. */
	landsAfter: number;
}

export const find = (host: Element, selector: string) => host.querySelector<HTMLElement>(selector);
const SVG = 'http://www.w3.org/2000/svg';
export function svg(viewBox: string, css: string, ...paths: Record<string, string | number>[]): SVGSVGElement {
	const node = document.createElementNS(SVG, 'svg');
	if (viewBox) node.setAttribute('viewBox', viewBox);
	node.setAttribute('aria-hidden', 'true');
	node.style.cssText = css;
	for (const path of paths) {
		const child = document.createElementNS(SVG, 'path');
		for (const [name, value] of Object.entries(path)) child.setAttribute(name, String(value));
		node.append(child);
	}
	return node;
}
export function box(css: string, ...children: Element[]): HTMLElement {
	const node = document.createElement('span');
	node.style.cssText = css;
	node.append(...children);
	return node;
}
/** A blank paper in the shape of `body`, with a sign on it: a cover, or the back of a picture. */
export function blank(body: HTMLElement, shape: Shape, icon: IconName, fill: string): HTMLElement {
	const paper = svg('', 'position:absolute;inset:0;width:100%;height:100%;overflow:visible',
		{ d: SHAPES[shape](body.clientWidth, body.clientHeight), fill, stroke: 'var(--w-line-strong)', 'stroke-width': 1.2 });
	const sign = svg('0 0 24 24', 'position:relative;width:32px;height:32px;fill:none;stroke:currentColor;stroke-width:1.4;stroke-linecap:round;stroke-linejoin:round');
	// The registry holds paths, circles and rectangles written in this repository.
	sign.innerHTML = ICONS[icon];
	return box('position:absolute;inset:0;display:grid;place-items:center;transform-origin:left;backface-visibility:hidden;color:var(--w-accent)', paper, sign);
}

/** The face of a post or page as it was, to lie over or under the new one. */
export function formerFace(scene: Scene, host: HTMLElement, was: Excerpt): HTMLElement {
	const old = find(host, '.body')!.cloneNode(true) as HTMLElement;
	const title = find(old, '.title'), lines = [...old.querySelectorAll('.line')];
	if (title) title.textContent = was.title;
	lines.forEach((line, index) => { line.textContent = was.lines[index] ?? ''; });
	old.style.transformOrigin = 'left';
	old.style.backfaceVisibility = 'hidden';
	return scene.add(host, old);
}

/** Drawn along its edge, in the accent color, which then dries. */
export const DRAWN: Keyframe[] = [
	{ strokeDasharray: '1 1', strokeDashoffset: 1, stroke: 'var(--w-accent)', strokeWidth: 2.4 },
	{ strokeDasharray: '1 1', strokeDashoffset: 0, stroke: 'var(--w-accent)', strokeWidth: 2.4, offset: 0.75 },
	{ strokeDasharray: '1 1', strokeDashoffset: 0 }
];
export const APPEARS: Keyframe[] = [{ opacity: 0 }, { opacity: 1 }];

/** What it says now, "Edited" or "New reply", comes up. */
export const word = (scene: Scene, host: HTMLElement) =>
	scene.act(find(host, '.body .word'), [{ transform: 'translateY(9px)', opacity: 0 }, { transform: 'none', opacity: 1 }], 200, { easing: OUT });
/** Its neighbours give a little when it lands. */
export function jolt(scene: Scene, near: Moment['near'], delay: number, by = 4): void {
	if (scene.pace < 0.6) return;
	for (const node of near) scene.act(node, [{ transform: 'none' }, { transform: `translateY(${by}px)`, offset: 0.3 }, { transform: 'translateY(-1px)', offset: 0.65 }, { transform: 'none' }], 200, { delay });
}
export { IN, OUT, SOFT };
