/**
 * "Say hi" on the hosting page leads into a room to write in, one page load later. This puts the
 * cursor into its text field, once. Not on a phone: the keyboard would cover half of a room that
 * its owner has never seen.
 */
const ASKED = 'wabi.cursorInRoom.v1';
const FIELD = '.main-content .composer__field textarea';

export function askForCursorInRoom(): void {
	try { sessionStorage.setItem(ASKED, String(Date.now())); } catch { /* then one click more */ }
}

export function putCursorInRoom(): void {
	let asked = 0;
	try {
		asked = Number(sessionStorage.getItem(ASKED));
		sessionStorage.removeItem(ASKED);
	} catch { /* nobody asked */ }
	if (!asked || Date.now() - asked > 60_000 || !matchMedia('(pointer: fine)').matches) return;
	const until = Date.now() + 8000;
	// Whoever clicks or types meanwhile is somewhere else already.
	const acts = ['pointerdown', 'keydown'] as const;
	const stop = () => { clearInterval(looking); for (const act of acts) removeEventListener(act, stop, true); };
	const looking = setInterval(() => {
		const field = document.querySelector<HTMLTextAreaElement>(FIELD);
		if (field && !field.disabled && field.offsetParent) field.focus();
		if (Date.now() > until || document.activeElement !== document.body) stop();
	}, 120);
	for (const act of acts) addEventListener(act, stop, true);
}
