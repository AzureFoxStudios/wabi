/**
 * Under a mouse that rests, every row that rolls by is "entered". Finding the place for its keys makes the browser lay
 * out the page each time, so while a list rolls its rows get no keys: the one that is there when it stops does.
 * Each list counts for itself. The one beside it may roll as it likes.
 */
const STILL_AFTER_MS = 120;
/** Without a wheel, one step is a list that follows its newest message or makes room for a picture. Rolling is several in a row. */
const ROLLS_FROM = 3;
/** What rolls this long after the wheel was turned over it still rolls because of it. */
const WHEEL_LASTS_MS = 1000;

interface Rolling {
	at: number;
	steps: number;
	waiting: { run: () => void; drop: () => void } | null;
	timer?: ReturnType<typeof setTimeout>;
}
/** Everything that rolled once. */
const lists = new WeakMap<object, Rolling>();
/** Where the wheel was turned last: what is under the mouse, and all that is around it. */
let wheel: { at: number; over: readonly EventTarget[] } = { at: Number.NEGATIVE_INFINITY, over: [] };
let listening = false;

/** Starts to listen for anything that rolls. Once is enough for all rows. */
export function watchRolling(): void {
	if (listening || typeof document === 'undefined') return;
	listening = true;
	document.addEventListener('wheel', (event) => { wheel = { at: performance.now(), over: event.composedPath() }; }, { capture: true, passive: true });
	document.addEventListener('scroll', ({ target }) => {
		if (!target) return;
		const now = performance.now();
		let list = lists.get(target);
		if (!list) lists.set(target, list = { at: Number.NEGATIVE_INFINITY, steps: 0, waiting: null });
		const wheeled = now - wheel.at < WHEEL_LASTS_MS && wheel.over.includes(target);
		list.steps = wheeled ? ROLLS_FROM : now - list.at < STILL_AFTER_MS ? list.steps + 1 : 1;
		list.at = now;
	}, { capture: true, passive: true });
}

const rest = (list: Rolling) => (list.steps < ROLLS_FROM ? 0 : STILL_AFTER_MS - (performance.now() - list.at));

/** A slow machine can take longer for one picture than the wait is. Whether it goes on rolling shows in the next one. */
function look(list: Rolling): void {
	requestAnimationFrame(() => {
		list.timer = undefined;
		const left = rest(list);
		if (left > 0) { list.timer = setTimeout(look, left, list); return; }
		const last = list.waiting;
		list.waiting = null;
		last?.run();
	});
}

/**
 * Runs `run` at once when the list `row` is in stands still, and says true. Otherwise only the last one asked there
 * runs once it does, and the `drop` of the one before it is called.
 */
export function whenStill(row: Element, run: () => void, drop: () => void): boolean {
	let list: Rolling | undefined;
	for (let one = row.parentElement; one && !list; one = one.parentElement) list = lists.get(one);
	list?.waiting?.drop();
	if (list) list.waiting = null;
	if (!list || rest(list) <= 0) { run(); return true; }
	list.waiting = { run, drop };
	list.timer ??= setTimeout(look, rest(list), list);
	return false;
}
