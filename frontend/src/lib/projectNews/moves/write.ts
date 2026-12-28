/** Write: it draws its own outline and is then written in. An edit rewrites the words that changed. */
import { ICONS } from '$lib/components/ui/icons';
import type { Scene } from '../scene';
import { APPEARS, box, DRAWN, find, IN, OUT, SOFT, svg, word, type Moves } from './shared';

const ink = (host: Element) => [...host.querySelectorAll('.body > .shape .ink')];
/** Letter by letter, as far as an eye can tell. */
const typed = (scene: Scene, node: Element | null, ms: number) =>
	scene.act(node, [{ clipPath: 'inset(-2px 100% -2px 0)' }, { clipPath: 'inset(-2px 0 -2px 0)' }], ms, { easing: `steps(${Math.max(6, Math.min(40, node?.textContent?.length ?? 14))})` });

/** Somebody is writing. */
async function dots(scene: Scene, host: Element, left: number, top: number): Promise<void> {
	const three = [0, 1, 2].map(() => box('width:6px;height:6px;border-radius:50%;background:var(--w-mute)'));
	const row = scene.add(host, box(`position:absolute;left:${left}px;top:${top}px;display:flex;gap:5px`, ...three));
	const hop = [{ transform: 'none' }, { transform: 'translateY(-7px)' }, { transform: 'none' }];
	await Promise.all(three.map((dot, index) => scene.act(dot, [...hop, ...hop.slice(1)], 480, { delay: index * 70, easing: SOFT })));
	row.remove();
}

const pencil = (scene: Scene, host: Element) => {
	const pen = svg('0 0 24 24', 'position:absolute;left:0;top:0;width:18px;height:18px;z-index:3;pointer-events:none;opacity:0;fill:var(--w-accent);stroke:var(--w-accent);stroke-width:1;stroke-linejoin:round');
	pen.innerHTML = ICONS.pencil;
	return scene.add(host, pen);
};
/** Where a line begins and ends within the thing. */
function ends(host: Element, node: Element): [from: number, to: number, y: number] {
	const outer = host.getBoundingClientRect(), line = node.getBoundingClientRect(), range = document.createRange();
	range.selectNodeContents(node);
	const x = line.left - outer.left;
	return [x, x + Math.min(range.getBoundingClientRect().width, line.width), line.bottom - outer.top - 20];
}
async function written(scene: Scene, host: Element, pen: SVGSVGElement, node: Element, ms: number): Promise<void> {
	const [from, to, y] = ends(host, node);
	const wobble = Array.from({ length: 17 }, (_, step) => ({ transform: `translate(${from + (to - from) * step / 16}px,${y + (step % 2 ? -3 : 1)}px) rotate(${step % 2 ? -7 : 5}deg)`, opacity: 1 }));
	scene.act(pen, wobble, ms, { fill: 'both' });
	await scene.act(node, [{ clipPath: 'inset(-4px 100% -4px 0)' }, { clipPath: 'inset(-4px 0 -4px 0)' }], ms);
}
async function lift(scene: Scene, pen: SVGSVGElement): Promise<void> {
	const at = getComputedStyle(pen).transform;
	await scene.act(pen, [{ transform: at, opacity: 1 }, { transform: `${at} translate(12px,-22px) rotate(20deg)`, opacity: 0 }], 260, { easing: 'ease-in', fill: 'both' });
}

/** Four strokes of a brush, one under the other. Every frame has the same corners, so they can glide. */
function strokes(done: number): string {
	const corners = ['0% 0%'];
	for (let row = 0; row < 4; row++) {
		const edge = Math.max(0, Math.min(1, done * 4 - row)) * 112 - 6;
		corners.push(`${edge + 5}% ${row * 25}%`, `${edge - 5}% ${(row + 1) * 25}%`);
	}
	return `polygon(${corners.join(',')},0% 100%)`;
}
const PAINTED: Keyframe[] = [0, 0.25, 0.5, 0.75, 1].map((done) => ({ clipPath: strokes(done) }));

export const write: Moves = {
	landsAfter: 380,
	async post(scene, { host }) {
		const title = find(host, '.title'), text = find(host, '.text');
		scene.act(find(host, '.fill'), APPEARS, 240, { delay: 330 });
		scene.act(find(host, '.meta'), APPEARS, 160, { delay: 420 });
		scene.act(find(host, '.votes'), APPEARS, 160, { delay: 900 });
		scene.hide(title, text);
		for (const line of ink(host)) scene.act(line, DRAWN, 680, { easing: SOFT });
		await scene.wait(470);
		await dots(scene, find(host, '.body')!, 16, 36);
		scene.show(title);
		await typed(scene, title, Math.min(700, 24 * (title?.textContent?.length ?? 0)));
		scene.show(text);
		await typed(scene, text, 280);
	},
	async page(scene, { host }) {
		scene.act(find(host, '.fill'), APPEARS, 260, { delay: 300 });
		scene.act(find(host, '.fold'), [{ opacity: 0, transform: 'translate(6px,-6px)' }, { opacity: 1, transform: 'none' }], 220, { delay: 560, easing: OUT });
		scene.act(find(host, '.meta'), APPEARS, 160, { delay: 420 });
		ink(host).forEach((line, index) => scene.act(line, DRAWN, 620, { delay: index * 160, easing: SOFT }));
		const lines = [...host.querySelectorAll('.title, .line')];
		scene.hide(...lines);
		await scene.wait(640);
		const pen = pencil(scene, host);
		for (const [index, line] of lines.entries()) {
			if (scene.over) return;
			scene.show(line);
			await written(scene, host, pen, line, index ? 300 : 420);
		}
		await lift(scene, pen);
	},
	async picture(scene, { host }) {
		const photo = find(host, '.photo'), caption = find(host, '.cap');
		scene.act(find(host, '.fill'), APPEARS, 240, { delay: 300 });
		scene.hide(caption, photo);
		for (const line of ink(host)) scene.act(line, DRAWN, 520, { easing: SOFT });
		await scene.wait(380);
		scene.show(photo);
		await scene.act(photo, PAINTED, 900, { easing: 'cubic-bezier(.3,0,.6,1)' });
		scene.show(caption);
		await typed(scene, caption, 260);
	},
	async comment(scene, { host, first }) {
		const pin = find(host, '.pin'), count = find(host, '.count');
		const outline = count?.querySelector('.ink');
		if (first) scene.act(outline, DRAWN, 420, { easing: SOFT });
		else scene.act(outline, [{ stroke: 'var(--w-accent)', strokeWidth: 2.2 }, {}], 600);
		if (!pin) return;
		scene.act(pin, [{ transform: 'scale(0)' }, { transform: 'none' }], 180, { delay: 300, easing: OUT });
		// A ring drawn around the place by hand.
		const ring = scene.add(pin.parentElement!, svg('0 0 30 30', `position:absolute;left:calc(${pin.style.left} - 15px);top:calc(${pin.style.top} - 15px);width:30px;height:30px;overflow:visible`,
			{ pathLength: 1, fill: 'none', stroke: 'var(--w-accent)', 'stroke-width': 2.4, 'stroke-linecap': 'round', d: 'M23 5C12-2 1 6 2 16s12 14 20 9 9-17-1-21' }));
		await scene.act(ring.firstElementChild, [{ strokeDasharray: '1 1', strokeDashoffset: 1 }, { strokeDasharray: '1 1', strokeDashoffset: 0, offset: 0.6 }, { strokeDasharray: '1 1', strokeDashoffset: 0, opacity: 0 }], 720, { easing: SOFT, fill: 'both' });
	},
	async reply(scene, { host, first }) {
		const tag = find(host, '.tag');
		word(scene, host);
		if (!tag) return;
		const outline = tag.querySelector('.ink'), discs = [...tag.querySelectorAll('.disc')], text = find(tag, '.n');
		if (first) {
			scene.hide(...discs, text);
			scene.act(tag.querySelector('.fill'), APPEARS, 160, { delay: 160 });
			scene.act(outline, DRAWN, 420, { easing: SOFT });
			await scene.wait(220);
			await dots(scene, tag, 16, 13);
			scene.show(...discs, text);
		} else scene.act(outline, [{ stroke: 'var(--w-accent)', strokeWidth: 2.2 }, {}], 500);
		scene.act(discs.at(-1), [{ transform: 'scale(0)' }, { transform: 'scale(1.25)', offset: 0.6 }, { transform: 'none' }], 260, { easing: OUT });
		await typed(scene, text, 260);
	},
	async solved(scene, { host }) {
		const [ring, check] = host.querySelectorAll('.seal path');
		const stroke = [{ strokeDasharray: '1 1', strokeDashoffset: 1, strokeWidth: 4 }, { strokeDasharray: '1 1', strokeDashoffset: 0, strokeWidth: 2.2 }];
		word(scene, host);
		scene.act(check, stroke, 240, { delay: 330, easing: OUT });
		await scene.act(ring, stroke, 360, { easing: SOFT });
	},
	async edit(scene, { host, was, quick }) {
		const pace = quick ? 0.45 : 1, title = find(host, '.title'), text = find(host, '.text');
		const now = [...host.querySelectorAll('.line')];
		const pen = pencil(scene, host);
		word(scene, host);
		if (was && text) {
			// The former words lie over the new ones until they are struck out.
			const old = scene.add(text.parentElement!, text.cloneNode(false) as HTMLElement);
			old.style.cssText = `position:absolute;left:${text.offsetLeft}px;top:${text.offsetTop}px;width:${text.offsetWidth}px`;
			const lines = was.lines.map((line) => { const node = (now[0] ?? text).cloneNode(false) as HTMLElement; node.classList.add('line'); node.textContent = line; old.append(node); return node; });
			scene.hide(text);
			const kept = new Set(now.map((line) => line.textContent));
			for (const line of lines.filter((one) => !kept.has(one.textContent))) {
				if (scene.over) return;
				const [from, , y] = ends(host, line);
				const mark = box('position:absolute;inset:1px 0;background:color-mix(in srgb, var(--w-accent) 26%, transparent);transform-origin:left');
				line.style.position = 'relative';
				line.append(mark);
				scene.act(pen, [{ transform: `translate(${from}px,${y}px)`, opacity: 1 }, { transform: `translate(${from}px,${y}px)`, opacity: 1 }], 200 * pace, { fill: 'both' });
				await scene.act(mark, [{ transform: 'scaleX(0)' }, { transform: 'scaleX(1)' }], 200 * pace, { easing: SOFT, fill: 'both' });
				await scene.act(line, [{ clipPath: 'inset(-4px 0 -4px 0)' }, { clipPath: 'inset(-4px 100% -4px 0)' }], 180 * pace, { easing: IN, fill: 'both' });
			}
			old.remove();
			scene.show(text);
		}
		const before = new Set(was?.lines);
		const changed = [...(was && title?.textContent !== was.title ? [title!] : []), ...now.filter((line) => !before.has(line.textContent ?? ''))];
		scene.hide(...changed);
		for (const line of changed) {
			if (scene.over) return;
			scene.show(line);
			await written(scene, host, pen, line, 380 * pace);
		}
		await lift(scene, pen);
	},
	vote(scene, arrow) {
		const path = arrow.querySelector('path');
		scene.style(arrow, 'overflow', 'visible');
		const length = path instanceof SVGPathElement ? path.getTotalLength() : 20;
		const accent = { strokeDasharray: `${length}`, stroke: 'var(--w-accent)' };
		return scene.act(path, [{ ...accent, strokeDashoffset: length }, { ...accent, strokeDashoffset: 0, offset: 0.8 }, { strokeDasharray: `${length}`, strokeDashoffset: 0 }], 420, { easing: SOFT });
	}
};
