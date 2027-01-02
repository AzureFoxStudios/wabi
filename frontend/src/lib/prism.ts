import Prism from 'prismjs';
import { readable } from 'svelte/store';
import { askUntilThere, scriptLater } from './loadLater';

// prismjs grammar components are classic scripts that mutate the GLOBAL Prism
// object. In the Rollup production build their top-level code can be inlined
// eagerly into shared chunks while the core stays inside a lazy __commonJS
// wrapper — the first bare `Prism.languages...` statement then throws
// "Prism is not defined" at chunk evaluation and kills the whole app-bundle
// dynamic import (Tim 2026-09-02: login succeeded at the transport level but
// the UI never left the Login screen). This module is the ONLY place that may
// touch prismjs: it pins the core instance to the global itself, and loads
// grammars through dynamic imports that cannot run before the pin.
const globalScope = globalThis as unknown as { Prism?: typeof Prism };
if (!globalScope.Prism) {
	globalScope.Prism = Prism;
}

// Every grammar the app uses, as one download (prismGrammars.ts lists them in the order they
// build on each other). One import per grammar, each waiting for the one before, cost 21 round
// trips in a row. The import stays dynamic: it must not run before the pin.
const getGrammars = scriptLater(() => import('./prismGrammars'), import.meta.url, () => true);

/**
 * True once the grammars have arrived. Who shows code in one color until then shows it again. They come with the first
 * code somebody sees, not with the app: while anybody follows this, they are asked for until they are there.
 */
export const grammarsHere = readable(false, (set) => {
	let wanted = true;
	// A look in passing (`get`) asks for nothing.
	void Promise.resolve().then(() => askUntilThere(getGrammars, () => wanted)).then((came) => { if (came) set(true); });
	return () => { wanted = false; };
});

/** Once, as soon as they are there. Never wait for them with anything else: code can be read without. What it gives back ends the waiting. */
export function whenGrammarsHere(then: () => void): () => void {
	let done = false, stop: (() => void) | undefined;
	stop = grammarsHere.subscribe((here) => {
		if (!here || done) return;
		done = true;
		stop?.();
		then();
	});
	if (done) stop();
	return stop;
}

export default Prism;
