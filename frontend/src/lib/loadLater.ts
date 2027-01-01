// Parts that come when somebody needs them, not with the app: what draws formulas, and the colors of code. People can
// read on without them, so what got lost on the way is asked for again, and nobody is told.
import { withoutNotice } from './failedScreenLoad';

const AGAIN_AFTER_MS = [2_000, 5_000, 15_000, 60_000];

/** That long, or until the connection is back. */
const pauseOrOnline = (ms: number) => new Promise<void>((go) => {
	const goOn = () => { clearTimeout(timer); removeEventListener('online', goOn); go(); };
	const timer = setTimeout(goOn, ms);
	addEventListener('online', goOn);
});

/** Asks until it is there, or until nobody wants it any more: then the answer is null. */
export async function askUntilThere<T>(ask: () => Promise<T>, wanted: () => boolean, pause: (ms: number) => Promise<void> = pauseOrOnline): Promise<T | null> {
	for (let tries = 0; wanted(); tries++) {
		try { return await ask(); } catch { await pause(AGAIN_AFTER_MS[Math.min(tries, AGAIN_AFTER_MS.length - 1)]); }
	}
	return null;
}

/** What is there, or on its way, is not fetched a second time. Only what failed is. */
export function once<T>(ask: () => Promise<T>): () => Promise<T> {
	let got: Promise<T> | null = null;
	return () => (got ??= ask().catch((error) => { got = null; throw error; }));
}

/** The address a build gave the file that such a line loads: it stands in the line itself. */
export function addressIn(line: string, from: string): string | null {
	const address = /\bimport\(\s*["'`]([^"'`]+)["'`]/.exec(line)?.[1];
	return address ? new URL(address, from).href : null;
}

/**
 * A script of the build that `ask` imports. `from` is the import.meta.url of the file this line stands in, and `take`
 * picks what is wanted of the script, or throws. The app asks for a reload when a part of it is missing
 * (failedScreenLoad.ts). Not for these. Chrome never asks a second time for the address of a script it could not load.
 */
export function scriptLater<T>(ask: () => Promise<unknown>, from: string, take: (file: Record<string, unknown>) => T): () => Promise<T> {
	let tries = 0;
	return once(async () => {
		const address = addressIn(String(ask), from);
		return take(await withoutNotice(() =>
			tries++ && address ? import(/* @vite-ignore */ `${address}${address.includes('?') ? '&' : '?'}again=${tries}`) : ask()
		) as Record<string, unknown>);
	});
}
