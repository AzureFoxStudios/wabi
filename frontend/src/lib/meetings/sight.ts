import type { News } from './book';

/** The news is often quicker than the card it is about. */
const DRAWN_WITHIN = 800;
const LOOK_EVERY = 100;

/** What somebody would press next, on the screen and with nothing over it. */
function pressable(button: Element): boolean {
	const { left, top, width, height } = button.getBoundingClientRect();
	if (!width || !height) return false;
	const there = document.elementFromPoint(left + width / 2, top + height / 2);
	return !!there && button.contains(there);
}

/**
 * Whether the card in the room already has under somebody's eyes what a notice would send them to: a notice
 * lies at the bottom, right on top of it. A card names itself with `data-planned`, and what answers a piece
 * of news with `data-answers`. A cancelled meeting has nothing to press, so that one is always said.
 */
export async function inSight(id: string, kind: News['kind']): Promise<boolean> {
	if (kind === 'cancelled') return false;
	let before = false;
	for (const until = Date.now() + DRAWN_WITHIN; ; ) {
		const here = [...document.querySelectorAll(`[data-planned="${CSS.escape(id)}"] [data-answers~="${kind}"]`)].some(pressable);
		// Twice in a row: what only scrolls past was not seen.
		if (here && before) return true;
		before = here;
		if (Date.now() >= until) return false;
		await new Promise((done) => setTimeout(done, LOOK_EVERY));
	}
}
