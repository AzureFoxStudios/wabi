// Whoever speaks in Safari's engine is heard: in a first call, by somebody who comes into the room later, and after a reload. It is
// the engine of every iPhone and iPad and of the Linux app, and Playwright's WebKit is the same one. Its sound starts in another
// order than Chrome's. It needs a sound server, or no sound moves in it at all: `pulseaudio --start` will do.
// WABI_CALL_TEST_OLD_APP=<frontend folder of an older copy> also lets that app speak and listen.
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { callWalk, startCallLab } from './call-lab.mjs';

const lab = await startCallLab(chromium, { mode: 'wabidb', webkit });
const { step, person, ringing, end } = callWalk(lab, "Safari's engine");
const wait = (ms) => new Promise((done) => setTimeout(done, ms));
/** Everybody here hears the tones of the other one, four in a second. The first seconds of a call do not count: pages are still loading. */
async function hear(...people) {
	await wait(2000);
	const heard = await Promise.all(people.map(async (one) => `${one.name}: ${(await one.listens(3000)).heard}`));
	assert.ok(heard.every((one) => Number(one.split(': ')[1]) >= 6), `tones heard in three seconds, of 12: ${heard.join(', ')}`);
}
/** A new page, whose sound starts for the first time. */
async function load(...people) {
	for (const one of people) { await one.page.reload(); await one.ready(); await one.page.mouse.click(5, 5); }
}

try {
	const ann = await person('Ann', { tones: true }), wes = await person('Wes', { safari: true, tones: true });
	for (const which of ['first', 'second', 'third', 'fourth']) await step(`a first call, the ${which} time: both hear each other`, async () => {
		await load(ann, wes);
		await ann.ring(wes);
		await ringing(wes, ann);
		await wes.answer();
		await hear(ann, wes);
		await ann.hangUp();
		await lab.ended(ann, wes);
	});
	const room = await lab.room(ann, wes);
	/** The speaker is in the room first; then the other one comes, comes again with a new page, and then the speaker does. */
	const meet = async (who, speaker, listener) => {
		await step(`${who}: heard by somebody who comes later`, async () => { await load(speaker, listener); await speaker.enter(room); await wait(3000); await listener.enter(room); await hear(speaker, listener); }, { fresh: false });
		await step(`${who}: heard after a reload of the one who listens`, async () => { await load(listener); await listener.enter(room); await hear(speaker, listener); }, { fresh: false });
		await step(`${who}: heard after a reload of their own`, async () => { await load(speaker); await speaker.enter(room); await hear(speaker, listener); }, { fresh: false });
		for (const one of [speaker, listener]) await one.leave(room);
	};
	await meet("Safari's engine", wes, ann);
	if (process.env.WABI_CALL_TEST_OLD_APP) {
		const olga = await person('Olga', { old: true, safari: true, tones: true }), otto = await person('Otto', { old: true, tones: true });
		for (const one of [olga, otto]) assert.equal((await lab.api(`/channels/${room}/join`, { token: one.account.token, body: {} })).status, 200);
		await meet("an older app in Safari's engine, to this one", olga, ann);
		await meet("this one in Safari's engine, to an older app", wes, otto);
		await meet("an older app in Safari's engine, to an older app", olga, otto);
	}
} finally {
	await lab.stop();
}
end();
process.exit();
