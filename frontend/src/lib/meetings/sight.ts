/** The news is often quicker than the card it is about. */
const DRAWN_WITHIN = 800;
const LOOK_EVERY = 100;

/** The button somebody would press next, on the screen and with nothing over it. */
function pressable(button: Element): boolean {
	const { left, top, width, height } = button.getBoundingClientRect();
	if (!width || !height) return false;
	const there = document.elementFromPoint(left + width / 2, top + height / 2);
	return !!there && button.contains(there);
}

/** Whether a question can be answered, or its hour taken, right where somebody is looking. */
export async function inSight(questionId: string): Promise<boolean> {
	for (const until = Date.now() + DRAWN_WITHIN; ; ) {
		const card = document.querySelector(`[data-question="${CSS.escape(questionId)}"]`);
		const next = card && (card.querySelector('[data-take]') ?? card.querySelector('[data-mark]'));
		if (next && pressable(next)) return true;
		if (Date.now() >= until) return false;
		await new Promise((done) => setTimeout(done, LOOK_EVERY));
	}
}
