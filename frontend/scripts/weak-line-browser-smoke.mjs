// On a weak line the voice stays on time and the picture gives way: smaller first, then one now and then or none, and it says
// so in a few words. When the line is good again it all comes back by itself. For calls that go through the server.
//   node scripts/weak-line-browser-smoke.mjs
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { callWalk, startCallLab, until } from './call-lab.mjs';

/** Kilobits a second. The voice alone needs about 120, a camera in full 600. */
const WEAK = 240, VERY_WEAK = 140;

const lab = await startCallLab(chromium, { mode: 'wabidb' });
const walk = callWalk(lab, 'through the server');

/** The voice comes about as quickly as on the good line, and it stays so. `most`: the longest it was late on the way there. */
async function onTime(one, quick, why) {
	const enough = (late) => late.pieces > 50 && late.middle < quick.middle + 300, began = Date.now();
	await until(`${one.name} hears the voice on time, ${why}`, async () => { const late = await one.voiceLate(3000); return enough(late) || late; }, 30_000);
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
}

try {
	const ann = await walk.person('weak_ann', { line: { delay: 30 } }), ben = await walk.person('weak_ben', { line: { delay: 30 } });
	await walk.step('in a voice room, the line of whoever has the camera on', async () => {
		const room = await lab.room(ann, ben);
		for (const one of [ann, ben]) { await one.enter(room); await walk.state(one, { inCall: true, connection: 'connected' }, 'in the room'); }
		await ann.press('openChannelCallPanel'); await ben.press('openChannelCallPanel');
		await weakAndBack(ann, ben, ben, 'up', [ann, ben]);
		for (const one of [ann, ben]) await one.leave(room);
	}, { limit: 300 });
	await walk.step('in a call of two, the line of whoever watches', async () => {
		await lab.connect(ann, ben);
		await ann.press('openChannelCallPanel');
		await weakAndBack(ann, ben, ann, 'down', [ann]);
		await ann.hangUp();
	}, { limit: 300 });
	walk.end();
} finally { await lab.stop(); }
