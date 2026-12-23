import Prism from 'prismjs';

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

let grammarsPromise: Promise<void> | null = null;

// Every grammar the app uses, as one download (prismGrammars.ts lists them in the order they
// build on each other). One import per grammar, each waiting for the one before, cost 21 round
// trips in a row before the app could open. The import stays dynamic: it must not run before the pin.
export function ensurePrismGrammars(): Promise<void> {
	grammarsPromise ??= import('./prismGrammars').then(
		() => undefined,
		(error) => {
			grammarsPromise = null; // a dropped download may be asked for again
			throw error;
		}
	);
	return grammarsPromise;
}

export default Prism;
