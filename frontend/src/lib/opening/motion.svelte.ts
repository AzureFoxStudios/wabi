import { browser } from '$app/environment';
import type { Clockwork } from './crew';

const device = browser ? matchMedia('(prefers-reduced-motion: reduce)') : null;
/** The device asks for stillness, or Wabi was told so in its own settings (lib/accessibility.ts). */
const quiet = () => !!device?.matches || document.documentElement.dataset.reduceMotion === 'true';

/** Whether anything on the opening page moves by itself: the lamps, the chat, the cat. */
class Motion {
	welcome = $state(browser && !quiet());
	held = $state(false);

	get runs(): boolean {
		return this.welcome && !this.held;
	}

	/** Asks again: the page starts before Wabi's own settings have arrived, and the device can change its mind. */
	watch(): () => void {
		const look = () => (this.welcome = !quiet());
		look();
		device?.addEventListener('change', look);
		return () => device?.removeEventListener('change', look);
	}
}

export const motion = new Motion();

/** Tells whether an element is in the window, or in the part of it that `rootMargin` leaves. */
function watchSight(element: Element, tell: (seen: boolean) => void, rootMargin?: string): () => void {
	const eyes = new IntersectionObserver((entries) => tell(entries.at(-1)!.isIntersecting), { rootMargin });
	eyes.observe(element);
	return () => eyes.disconnect();
}

/** Plays while the element is in the middle of the window. Every window has one, also where a page that somebody has enlarged never fits in. */
export const plays = (...all: Clockwork[]) => (element: Element) => {
	let seen = $state(false);
	$effect(() => watchSight(element, (now) => (seen = now), '-45% 0px'));
	$effect(() => {
		if (seen && motion.runs) for (const one of all) one.go();
		return () => { for (const one of all) one.stop(); };
	});
};

/** What is drawn in here waits while it is out of sight. As long as anything moves, a phone draws the page 60 times a second. */
export const rests = (element: HTMLElement | SVGElement) => watchSight(element, (seen) => element.style.setProperty('--run', seen ? '' : 'paused'));

/** Goes to a part of this page. Never with a link to its #name: here that is an address in the community (app.html). */
export function show(id: string): void {
	const part = document.getElementById(id);
	part?.scrollIntoView({ behavior: motion.runs ? 'smooth' : 'auto', block: part instanceof HTMLInputElement ? 'center' : 'start' });
	part?.focus({ preventScroll: true });
}
