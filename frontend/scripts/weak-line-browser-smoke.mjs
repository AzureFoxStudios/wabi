// On a weak line the voice stays on time and the picture gives way: smaller first, then one now and then or none, and it says
// so in a few words. When the line is good again it all comes back by itself. With one bar of signal there is room for the voice
// alone, made smaller; in a voice room the others go on seeing each other. For calls that go through the server.
//   node scripts/weak-line-browser-smoke.mjs
// WABI_CALL_TEST_OLD_APP=<frontend folder of an older copy> puts that app on the other side, for a step of its own.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { callWalk, startCallLab, until } from './call-lab.mjs';

/** Kilobits a second. The voice alone needs about 120, on a weak line 35, and a camera in full 600. */
const WEAK = 240, VERY_WEAK = 60;
/** As a phone has it far from the next mast: kilobits a second from this person and to them, and the way there takes 0.3 s. */
const ONE_BAR = { up: 50, down: 100, delay: 300 };

const lab = await startCallLab(chromium, { mode: 'wabidb' });
const walk = callWalk(lab, 'through the server');

/** The voice comes about as quickly as on the good line, after so many seconds at most, and it stays so. `further`: how much
 *  longer the way itself takes now. On a weak line it comes in pieces of 120 ms, eight a second. */
async function onTime(one, quick, why, further = 0, within = 30) {
	const enough = (late) => late.pieces >= 20 && late.gap < 1000 && late.middle < quick.middle + further + 300, began = Date.now();
	await until(`${one.name} hears the voice on time, ${why}`, async () => { const late = await one.voiceLate(3000); return enough(late) || late; }, within * 1000);
	const took = Math.round((Date.now() - began) / 1000), after = await one.voiceLate(6000);
	console.log(`        ${why}: on time after ${took} s, then ${JSON.stringify(after)}`);
	assert.ok(enough(after), `the voice got late again, ${why}: ${JSON.stringify(after)}, on the good line ${JSON.stringify(quick)}`);
}

/** The words about the picture stand on the call screen of these people, or no longer. */
const says = (people, words, state = 'visible') => Promise.all(people.map((one) => one.page.locator('.call-stage').getByText(words).first().waitFor({ state })));

/** `one` looks at the camera of `other`; the line of `weak` gets weak on its way `way`, then worse, then good again. */
async function weakAndBack(one, other, weak, way, told) {
	await other.stampVoice();
	const quick = await one.voiceLate(3000);
	await other.camera();
	await one.moves(other, 'camera', 'on a good line');

	weak.line.change({ [way]: WEAK });
	await onTime(one, quick, 'on a weak line');
	const small = await one.picture(other);
	console.log(`        the picture: ${JSON.stringify(small)}, on the screen: ${JSON.stringify(await one.screen())}`);
	assert.ok(small?.perSecond >= 1 && small.width < 640, `the picture did not get smaller, or stopped: ${JSON.stringify(small)}`);
	await says(told, /^Weak connection/);

	weak.line.change({ [way]: VERY_WEAK });
	await onTime(one, quick, 'on a line that hardly carries the voice');
	await says(told, /^Weak connection: (still|no) picture/);

	// Where not even the smallest picture had room there is none for half a minute or a minute, and then it grows again.
	weak.line.change({ [way]: 0 });
	await until(`${one.name} has the whole picture again`, async () => { const seen = await one.picture(other); return (seen?.width === 640 && seen.perSecond > 12) || seen; }, 150_000);
	await says(told, /^Weak connection/, 'hidden');
	await other.camera();
	await usualAgain(one);
}

/** 25 pieces a second. A line that got better is tried after a minute or two. */
const usualAgain = (one) => until(`${one.name} hears the usual voice again`, async () => { const late = await one.voiceLate(3000); return late.pieces > 60 || late; }, 150_000);

/** People do not update at the same moment. An older app knows nothing of a small voice: it plays one, and its own stays as it is. */
async function withOlderApp() {
	const ann = await walk.person('weak_ann', { line: { delay: 30 } }), old = await walk.person('weak_old', { old: true });
	await walk.step('an older app hears the small voice and then the usual one again, and is heard itself', async () => {
		await lab.connect(ann, old);
		await ann.stampVoice(); await old.stampVoice();
		const quick = await old.voiceLate(3000);
		ann.line.change({ ...ONE_BAR, down: 300 });
		for (const one of [old, ann]) await onTime(one, quick, `with an older app, ${one.name} listens`, ONE_BAR.delay - 30);
		const { pieces } = await old.voiceLate(3000);
		assert.ok(pieces < 40, `${pieces} pieces in three seconds are no small voice`);
		await old.hearsInGroup(ann, true, 'made smaller');
		ann.line.change({ up: 0, down: 0, delay: 30 });
		await usualAgain(old);
		await old.hearsInGroup(ann, true, 'as usual');
		await ann.hearsInGroup(old, true, 'at the end');
		await ann.hangUp();
	}, { limit: 300 });
}

async function everybodyNew() {
	const ann = await walk.person('weak_ann', { line: { delay: 30 } }), ben = await walk.person('weak_ben', { line: { delay: 30 } });
	await walk.step('in a voice room, the line of whoever has the camera on', async () => {
		const room = await lab.room(ann, ben);
		for (const one of [ann, ben]) { await one.enter(room); await walk.state(one, { inCall: true, connection: 'connected' }, 'in the room'); }
		await ann.press('openChannelCallPanel'); await ben.press('openChannelCallPanel');
		await weakAndBack(ann, ben, ben, 'up', [ann, ben]);
		for (const one of [ann, ben]) await one.leave(room);
	}, { limit: 300 });
	await walk.step('in a voice room of three, one of them on one bar of signal: voices for them, pictures for the others', async () => {
		const cat = await walk.person('weak_cat', { line: { delay: 30 } }), room = await lab.room(ann, ben, cat);
		for (const one of [ann, ben, cat]) { await one.enter(room); await walk.state(one, { inCall: true, connection: 'connected' }, 'in the room'); }
		await cat.press('openChannelCallPanel');
		await ann.stampVoice(); await ben.stampVoice();
		const quick = await cat.voiceLate(3000);
		for (const one of [ann, ben]) await one.camera();
		for (const one of [ann, ben]) await cat.moves(one, 'camera', 'on a good line');
		cat.line.change(ONE_BAR);
		// What both cameras sent until then has to come through first.
		await onTime(cat, quick, 'on one bar, with two cameras on in the room', ONE_BAR.delay - 30, 60);
		const seen = await ann.picture(ben), again = cat.page.getByRole('button', { name: 'Show them again' }).first();
		assert.ok(seen?.width >= 480 && seen.perSecond > 10, `the others see only ${JSON.stringify(seen)}`);
		await cat.page.getByText('The pictures are off for you').first().waitFor();
		cat.line.change({ up: 0, down: 0, delay: 30 });
		await again.click();
		for (const one of [ann, ben]) await cat.moves(one, 'camera', 'when they asked for it');
		await again.waitFor({ state: 'hidden' });
		for (const one of [ann, ben, cat]) { if (one !== cat) await one.camera(); await one.leave(room); }
		await cat.context.close();
	}, { limit: 300 });
	await walk.step('in a call of two, the line of whoever watches', async () => {
		await lab.connect(ann, ben);
		await ann.press('openChannelCallPanel');
		await weakAndBack(ann, ben, ann, 'down', [ann]);
		await ann.hangUp();
	}, { limit: 300 });
	await walk.step('in a call of two on one bar of signal, and when there is none for a while', async () => {
		await lab.connect(ann, ben);
		await ann.press('openChannelCallPanel');
		await ann.stampVoice(); await ben.stampVoice();
		const quick = await ben.voiceLate(3000), noSignal = ann.page.locator('.call-head').getByText('No signal right now');
		const bothOnTime = async (why, within) => { for (const one of [ben, ann]) await onTime(one, quick, `${why}, ${one.name} listens`, ONE_BAR.delay - 30, within); };
		ann.line.change(ONE_BAR);
		await bothOnTime('on one bar');
		ann.line.change({ dead: true });
		await noSignal.waitFor();
		ann.line.change({ dead: false });
		await noSignal.waitFor({ state: 'hidden' });
		await bothOnTime('on one bar again');
		await ann.hangUp();
		await lab.connect(ann, ben);
		await ann.stampVoice(); await ben.stampVoice();
		await bothOnTime('in a call that begins on one bar', 6);
		ann.line.change({ up: 0, down: 0, delay: 30 });
		await ann.hangUp();
	}, { limit: 300 });
}

try {
	await (process.env.WABI_CALL_TEST_OLD_APP ? withOlderApp() : everybodyNew());
	walk.end();
} finally { await lab.stop(); }
