/**
 * A start whose answer never came may have arrived all the same. Whoever starts the same again, also after the page
 * was loaded anew, asks with the same number and gets that presentation instead of a second one.
 */
interface Asked { id: string; what: string }
type Shelf = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
const keyOf = (who: string, deck: string) => `wabi:present-start:${who}:${deck}`;

/** Short enough to keep: the slides with their pictures can be megabytes. */
function mark(text: string): string {
	let one = 0xdeadbeef, two = 0x41c6ce57;
	for (let at = 0; at < text.length; at++) {
		const code = text.charCodeAt(at);
		one = Math.imul(one ^ code, 2654435761);
		two = Math.imul(two ^ code, 1597334677);
	}
	return `${text.length}.${(one >>> 0).toString(36)}.${(two >>> 0).toString(36)}`;
}
/** For a browser that keeps nothing for a page: until it is loaded anew. */
const here = new Map<string, Asked>();
/** `who`: account and server. `slides`: what the others will see. Something else, or another channel, is a new presentation. */
export function askedStart(who: string, deck: string, channel: string, slides: string, shelf: () => Shelf = () => sessionStorage): string {
	const key = keyOf(who, deck), what = mark(JSON.stringify([channel, slides]));
	let last = here.get(key) ?? null;
	try { last ??= JSON.parse(shelf().getItem(key) ?? 'null') as Asked | null; } catch { /* Not readable: a new one. */ }
	if (last?.what === what) return last.id;
	const asked = { id: crypto.randomUUID(), what };
	here.set(key, asked);
	try { shelf().setItem(key, JSON.stringify(asked)); } catch { /* Then only until the page is loaded anew. */ }
	return asked.id;
}
export function forgetStart(who: string, deck: string, shelf: () => Shelf = () => sessionStorage): void {
	here.delete(keyOf(who, deck));
	try { shelf().removeItem(keyOf(who, deck)); } catch { /* as above */ }
}
/** For tests: the page is loaded anew. */
export const loadedAnew = (): void => here.clear();
