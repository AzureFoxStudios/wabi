/** How fast pictures follow each other when many come at once. */

/** A picture this long after the last one starts again at the normal speed. */
export const REST_MS = 8000;
/** More than this many waiting: the oldest of them lie there at once, so nothing falls far behind. */
export const WAITING_MAX = 60;

/** Three come in at the normal speed; from there each one is quicker, down to a floor. `n` came before it. */
export const speed = (n: number) => (n < 3 ? 1 : Math.max(0.38, 0.9 ** (n - 2)));
/** Milliseconds until the next one. */
export const gap = (n: number, waiting: number) => Math.max(38, (n < 3 ? 170 : 170 * 0.8 ** (n - 2)) * (waiting > 20 ? 0.7 : 1));
