import { browser } from '$app/environment';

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

/** Goes to a part of this page. Never with a link to its #name: here that is an address in the community (app.html). */
export function show(id: string): void {
	const part = document.getElementById(id);
	part?.scrollIntoView({ behavior: motion.runs ? 'smooth' : 'auto', block: part instanceof HTMLInputElement ? 'center' : 'start' });
	part?.focus({ preventScroll: true });
}
