import { IN, OUT, type Scene } from './scene';

/** The old number leaves and the new one comes: upwards for more. */
export function roll(scene: Scene, number: Element, was: string, direction = 1): void {
	if (!(number instanceof HTMLElement) || !number.parentElement) return;
	const old = document.createElement('span');
	old.style.cssText = `position:absolute;left:${number.offsetLeft}px;top:${number.offsetTop}px`;
	old.textContent = was;
	scene.add(number.parentElement, old);
	void scene.act(old, [{ transform: 'none', opacity: 1 }, { transform: `translateY(${-13 * direction}px)`, opacity: 0 }], 190, { easing: IN, fill: 'both' });
	void scene.act(number, [{ transform: `translateY(${15 * direction}px)`, opacity: 0 }, { transform: `translateY(${-3 * direction}px)`, opacity: 1, offset: 0.65 }, { transform: 'none' }], 280, { delay: 60, easing: OUT });
}
