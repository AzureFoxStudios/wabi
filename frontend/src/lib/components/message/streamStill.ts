/**
 * Under a mouse that rests, every row that rolls by is "entered". Finding the place for its keys makes the browser lay
 * out the page each time, so while something rolls nobody gets keys: the row that is there when it stops does.
 */
const STILL_AFTER_MS = 120;
/** Without a wheel, one step is a list that follows its newest message or makes room for a picture. Rolling is several in a row. */
const ROLLS_FROM = 3;
/** What rolls this long after the wheel was turned still rolls because of it. */
const WHEEL_LASTS_MS = 1000;

let rolledAt = Number.NEGATIVE_INFINITY;
let wheeledAt = Number.NEGATIVE_INFINITY;
let steps = 0;
let listening = false;
let waiting: { run: () => void; drop: () => void } | null = null;
let timer: ReturnType<typeof setTimeout> | undefined;

/** Starts to listen for anything that rolls. Once is enough for all rows. */
export function watchRolling(): void {
	if (listening || typeof document === 'undefined') return;
	listening = true;
	document.addEventListener('wheel', () => { wheeledAt = performance.now(); }, { capture: true, passive: true });
	document.addEventListener('scroll', () => {
		const now = performance.now();
		steps = now - wheeledAt < WHEEL_LASTS_MS ? ROLLS_FROM : now - rolledAt < STILL_AFTER_MS ? steps + 1 : 1;
		rolledAt = now;
	}, { capture: true, passive: true });
}

const rest = () => (steps < ROLLS_FROM ? 0 : STILL_AFTER_MS - (performance.now() - rolledAt));

/** A slow machine can take longer for one picture than the wait is. Whether it goes on rolling shows in the next one. */
const look = (): void => { requestAnimationFrame(seen); };
function seen(): void {
	timer = undefined;
	const left = rest();
	if (left > 0) { timer = setTimeout(look, left); return; }
	const last = waiting;
	waiting = null;
	last?.run();
}

/**
 * Runs `run` at once when nothing rolls and says true. Otherwise only the last one asked runs once everything stands
 * still, and the `drop` of the one before it is called.
 */
export function whenStill(run: () => void, drop: () => void): boolean {
	waiting?.drop();
	waiting = null;
	if (rest() <= 0) { run(); return true; }
	waiting = { run, drop };
	timer ??= setTimeout(look, rest());
	return false;
}
