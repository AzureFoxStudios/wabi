import './flow.css';
import { MOST_MAPS, hasFlow, sketchOf } from './fences';

// ---------------------------------------------------------------------------
// The one door between a text and its flow maps. Every place that shows text
// uses this the same way:  <div use:flowMaps={{ html, mode: 'card' }}>{@html html}</div>
//
// A map starts as its title and a small sketch, made of nothing but the text. The
// player is only fetched when somebody comes near, so a room with a map in it
// opens as fast as one without.
// ---------------------------------------------------------------------------

export interface FlowPlace {
	/** What stands in the element, as HTML or as the text it comes from. When it changes, the maps are looked for again. */
	html: string;
	/** card: one view at a time, for a conversation. page: everything below each other. */
	mode?: Mode;
	/** Why this text may not go to a room the server can read (privacy/contentEgress.ts), in words. */
	kept?: string | null;
}
type Mode = 'card' | 'page';

interface Shown {
	/** The code block the map was written in. It stays, unseen, because {@html} owns it. */
	pre: HTMLElement;
	host: HTMLElement;
	source: string;
	stop: () => void;
}

const MARKS = 'pre.language-flow, pre[data-reader-language="flow"]';
/** A whole page may hold a few more than a message. */
const MOST_ON_PAGE = 30;
/** How high a map was the last time, so that nothing jumps when it comes back. */
const heights = new Map<string, number>();

/** Is there a map in this? Cheap enough to ask for every message. */
export const holdsFlow = (html: string): boolean => html.includes('language-flow') || html.includes('data-reader-language="flow"') || hasFlow(html);

export function flowMaps(node: HTMLElement, place: FlowPlace) {
	let shown: Shown[] = [];
	let mode: Mode = place.mode ?? 'card';
	let html = place.html;
	let kept = place.kept;
	let gone = false;

	const look = () => {
		if (gone) return;
		const found = [...node.querySelectorAll<HTMLElement>(MARKS)].filter((pre) => !pre.closest('.flow-place')).slice(0, mode === 'card' ? MOST_MAPS : MOST_ON_PAGE);
		// {@html} throws its old elements away without a word. A map that is still in the new text moves
		// over and plays on; the others have to go.
		const lost = shown.filter((one) => !found.includes(one.pre) || one.pre.textContent !== one.source);
		const staying = shown.filter((one) => !lost.includes(one));
		shown = found.map((pre) => {
			const same = staying.find((one) => one.pre === pre);
			if (same) return same;
			const at = lost.findIndex((one) => one.source === pre.textContent);
			if (at < 0) return show(pre, mode, () => kept);
			const [moved] = lost.splice(at, 1);
			moved.pre = pre;
			pre.style.display = 'none';
			pre.after(moved.host);
			return moved;
		});
		for (const one of lost) one.stop();
	};
	const clear = () => {
		for (const one of shown) one.stop();
		shown = [];
	};
	if (holdsFlow(html)) look();
	return {
		update(next: FlowPlace) {
			const nextMode = next.mode ?? 'card';
			kept = next.kept;
			if (next.html === html && nextMode === mode) return;
			if (nextMode !== mode) clear();
			html = next.html;
			mode = nextMode;
			// After {@html} has put the new text in.
			if (shown.length || holdsFlow(html)) queueMicrotask(look);
		},
		destroy() {
			gone = true;
			clear();
		}
	};
}

function show(pre: HTMLElement, mode: Mode, kept: () => string | null | undefined): Shown {
	const source = pre.textContent ?? '';
	const host = document.createElement('div');
	host.className = `flow-place flow-place--${mode}`;
	pre.style.display = 'none';
	pre.after(host);
	const { box, height } = sketch(source, host.clientWidth);
	host.append(box);
	const key = () => `${mode} ${Math.round(host.clientWidth / 20)} ${source}`;
	box.style.minHeight = `${heights.get(key()) ?? height}px`;
	// Holding a slider is no long press on the message.
	host.addEventListener('touchstart', (event) => (event.target as Element).closest('input') && event.stopPropagation(), { passive: true });

	let stopped = false;
	let off: (() => void) | null = null;
	const play = async () => {
		watch.disconnect();
		const loaded = await Promise.all([import('svelte'), import('./FlowCard.svelte')]).catch((error) => {
			// No line right now. The sketch stays, and it tries again.
			console.warn('[flow] the player did not load', error);
			setTimeout(() => !stopped && watch.observe(host), 5000);
		});
		if (!loaded || stopped) return;
		const [{ mount, unmount }, { default: FlowCard }] = loaded;
		const card = document.createElement('div');
		host.style.minHeight = `${host.offsetHeight}px`;
		try {
			const app = mount(FlowCard, { target: card, props: { source, mode, kept } });
			host.replaceChildren(card);
			off = () => {
				if (host.offsetHeight) {
					heights.delete(key());
					heights.set(key(), host.offsetHeight);
					if (heights.size > 60) heights.delete(heights.keys().next().value!);
				}
				void unmount(app);
			};
		} catch (error) {
			// Trying again would not help. Its lines are better than nothing.
			console.error('[flow] this map cannot be shown', error);
			host.hidden = true;
			one.pre.style.display = '';
		}
		requestAnimationFrame(() => (host.style.minHeight = ''));
	};
	const watch = new IntersectionObserver((entries) => entries.some((entry) => entry.isIntersecting) && void play(), { rootMargin: '240px 0px' });
	watch.observe(host);
	const one: Shown = {
		pre, host, source,
		stop() {
			stopped = true;
			watch.disconnect();
			off?.();
			host.remove();
			one.pre.style.display = '';
		}
	};
	return one;
}

/** Title, a line about it and the longest way through, drawn with nothing but what the page has already. */
function sketch(source: string, width: number): { box: HTMLElement; height: number } {
	const { title, about, way, numbers, views } = sketchOf(source);
	const flat = way.length * 96 <= width - 34;
	const box = document.createElement('div');
	box.className = 'flow-sketch';
	const add = (to: HTMLElement, tag: string, text = '') => {
		const element = document.createElement(tag);
		element.textContent = text;
		to.append(element);
		return element;
	};
	if (title) add(box, 'strong', title);
	if (about) add(box, 'span', about);
	const path = add(box, 'div');
	path.className = `flow-sketch__way${flat ? ' is-flat' : ''}`;
	way.forEach((name, i) => {
		if (i) add(path, 'i');
		add(path, 'span', name);
	});
	// About as high as the map will be: its bar and key, and what else it says it has.
	return { box, height: 190 + (about ? 20 : 0) + (numbers ? 70 : 0) + (views ? 45 : 0) + (flat ? 100 : 97 * way.length) };
}
