import Prism from 'prismjs';
import { writable } from 'svelte/store';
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

/** True once the grammars have arrived. Who shows code in one color until then shows it again. */
export const grammarsHere = writable(false);

// Every grammar the app uses, as one download (prismGrammars.ts lists them in the order they
// build on each other). One import per grammar, each waiting for the one before, cost 21 round
// trips in a row. The import stays dynamic: it must not run before the pin.
const getGrammars = scriptLater(() => import('./prismGrammars'), import.meta.url, () => true);
let coming: Promise<void> | null = null;

/** They come with the first code somebody sees, not with the app, and are asked for until they are there. Never wait for them with anything else: code can be read without. */
export function ensurePrismGrammars(): Promise<void> {
	return (coming ??= askUntilThere(getGrammars, () => true).then(() => grammarsHere.set(true)));
}

export default Prism;
