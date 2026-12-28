/**
 * One thing being moved. Whatever a scene hides, adds or starts is undone when it ends, also when it
 * is cut short: the thing then simply stands there as it is.
 */
export const IN = 'cubic-bezier(.5,0,.9,.6)';
export const OUT = 'cubic-bezier(.2,.7,.3,1)';
export const SOFT = 'ease-in-out';
export type Found = Element | null | undefined;

const playing = new Set<Scene>();
// Nobody sees a hidden tab, so nothing moves there.
if (typeof document !== 'undefined') document.addEventListener('visibilitychange', () => {
	if (document.hidden) for (const scene of [...playing]) scene.end();
});

export class Scene {
	over = false;
	#animations = new Set<Animation>();
	#waiting = new Set<() => void>();
	#undo: (() => void)[] = [];
	/** Below 1 it goes faster. */
	constructor(readonly pace = 1) { playing.add(this); }

	act(node: Found, frames: Keyframe[], ms: number, options: { delay?: number; easing?: string; fill?: FillMode } = {}): Promise<void> {
		if (this.over || !node) return Promise.resolve();
		const { delay = 0, easing = 'linear', fill = 'backwards' } = options;
		const animation = node.animate(frames, { duration: ms * this.pace, delay: delay * this.pace, easing, fill });
		this.#animations.add(animation);
		return animation.finished.then(() => {}, () => {});
	}
	wait(ms: number): Promise<void> {
		if (this.over) return Promise.resolve();
		return new Promise((resolve) => {
			const done = () => { clearTimeout(timer); this.#waiting.delete(done); resolve(); };
			const timer = setTimeout(done, ms * this.pace);
			this.#waiting.add(done);
		});
	}
	/** Out of sight until the scene ends or `show` brings it back. */
	hide(...nodes: Found[]): void {
		for (const node of nodes) this.style(node, 'visibility', 'hidden');
	}
	show(...nodes: Found[]): void {
		for (const node of nodes) if (node instanceof HTMLElement || node instanceof SVGElement) node.style.removeProperty('visibility');
	}
	style(node: Found, name: string, value: string): void {
		if (this.over || !(node instanceof HTMLElement || node instanceof SVGElement)) return;
		node.style.setProperty(name, value);
		this.#undo.push(() => node.style.removeProperty(name));
	}
	/** A thing that exists only while this plays. */
	add<T extends Element>(host: Element, node: T): T {
		if (!this.over) {
			host.append(node);
			this.#undo.push(() => node.remove());
		}
		return node;
	}
	end(): void {
		if (this.over) return;
		this.over = true;
		playing.delete(this);
		for (const animation of this.#animations) animation.cancel();
		for (const undo of this.#undo) undo();
		for (const done of [...this.#waiting]) done();
	}
}
