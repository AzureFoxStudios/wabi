import { sketchOf } from './fences';

// ---------------------------------------------------------------------------
// The one door between a text and its flow maps. Every place that shows text
// uses this the same way:  <div use:flowMaps={{ html, mode: 'card' }}>{@html html}</div>
//
// A map starts as its title and a small sketch, made of nothing but the text. The
// player is only fetched when somebody comes near, so a room with a map in it
// opens as fast as one without.
// ---------------------------------------------------------------------------

export interface FlowPlace {
	/** What is inside the element. When it changes, the maps are looked for again. */
	html: string;
	/** card: one view at a time, for a conversation. page: everything below each other. */
	mode?: 'card' | 'page';
}

interface Shown {
	pre: HTMLElement;
	host: HTMLElement;
	source: string;
	stop: () => void;
}

const MARKS = 'pre.language-flow, pre > code.language-flow, pre[data-reader-language="flow"], pre > code[data-reader-language="flow"]';
/** How high a map was the last time, so that nothing jumps when it comes back. */
const heights = new Map<string, number>();

/** Is there a map in this rendered text? Cheap enough to ask for every message. */
export const holdsFlow = (html: string): boolean => html.includes('language-flow') || html.includes('data-reader-language="flow"');

export function flowMaps(node: HTMLElement, place: FlowPlace) {
	let shown: Shown[] = [];
	let mode = place.mode ?? 'card';
	let html = place.html;
	let gone = false;

	const look = () => {
		if (gone) return;
		const found = new Set([...node.querySelectorAll<HTMLElement>(MARKS)].map((mark) => (mark.tagName === 'PRE' ? mark : mark.parentElement!)));
		// {@html} throws its old elements away without a word; what belonged to them has to go too.
		shown = shown.filter((one) => {
			if (found.has(one.pre) && one.pre.textContent === one.source) return true;
			one.stop();
			return false;
		});
		for (const pre of found) if (!shown.some((one) => one.pre === pre)) shown.push(show(pre, mode));
	};
	if (holdsFlow(html)) look();
	return {
		update(next: FlowPlace) {
			if (next.html === html && (next.mode ?? 'card') === mode) return;
			html = next.html;
			mode = next.mode ?? 'card';
			if (shown.length || holdsFlow(html)) queueMicrotask(look);
		},
		destroy() {
			gone = true;
			for (const one of shown) one.stop();
			shown = [];
		}
	};
}

function show(pre: HTMLElement, mode: 'card' | 'page'): Shown {
	const source = pre.textContent ?? '';
	const host = document.createElement('div');
	host.className = 'flow-place';
	const key = () => `${mode} ${Math.round(host.clientWidth / 20)} ${source}`;
	host.append(sketch(source));
	pre.hidden = true;
	pre.after(host);
	const known = heights.get(key());
	if (known) host.style.minHeight = `${known}px`;
	// A tap on the map is a tap on the map, not on the message around it, and holding a slider is no long press.
	for (const kind of ['click', 'dblclick'] as const) host.addEventListener(kind, (event) => event.stopPropagation());
	host.addEventListener('touchstart', (event) => (event.target as Element).closest('input') && event.stopPropagation(), { passive: true });

	let stopped = false;
	let off: (() => void) | null = null;
	const play = async () => {
		watch.disconnect();
		try {
			const [{ mount, unmount }, { default: FlowCard }] = await Promise.all([import('svelte'), import('./FlowCard.svelte')]);
			if (stopped) return;
			const card = document.createElement('div');
			const app = mount(FlowCard, { target: card, props: { source, mode } });
			host.replaceChildren(card);
			requestAnimationFrame(() => (host.style.minHeight = ''));
			off = () => {
				if (host.offsetHeight) {
					heights.delete(key());
					heights.set(key(), host.offsetHeight);
					if (heights.size > 60) heights.delete(heights.keys().next().value!);
				}
				void unmount(app);
			};
		} catch (error) {
			// No line right now: the text itself is still there to read, and scrolling back tries again.
			console.warn('[flow] the player did not load', error);
			pre.hidden = false;
			if (!stopped) setTimeout(() => !stopped && watch.observe(host), 5000);
		}
	};
	const watch = new IntersectionObserver((entries) => entries.some((entry) => entry.isIntersecting) && void play(), { rootMargin: '240px 0px' });
	watch.observe(host);
	return {
		pre, host, source,
		stop() {
			stopped = true;
			watch.disconnect();
			off?.();
			host.remove();
			pre.hidden = false;
		}
	};
}

/** Title, a line about it and the first way through, drawn with nothing but what the page has already. */
function sketch(source: string): HTMLElement {
	const { title, about, way } = sketchOf(source);
	const box = document.createElement('div');
	box.className = 'flow-sketch';
	const add = (tag: string, text: string, name = '') => {
		const el = document.createElement(tag);
		el.textContent = text;
		if (name) el.className = name;
		return el;
	};
	if (title) box.append(add('strong', title));
	if (about) box.append(add('p', about));
	const path = document.createElement('div');
	path.className = 'flow-sketch__way';
	way.forEach((name) => path.append(add('span', name)));
	box.append(path);
	return box;
}
