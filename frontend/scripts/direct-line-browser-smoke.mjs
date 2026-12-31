// A direct call on one bar of signal: the voice takes less by itself, so that half a minute later both hear each other in
// good time, and is whole again when the line is good. From Thailand to Florida it is whole all the time.
//   node scripts/direct-line-browser-smoke.mjs
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { callWalk, startCallLab, until } from './call-lab.mjs';

/** Kilobits a second from this person and to them, ms each way, so many packets of 100 lost. */
const ONE_BAR = { up: 50, down: 100, delay: 300, loss: 1 }, FAR = { up: 20_000, down: 50_000, delay: 125, loss: 1 }, GOOD = { up: 0, down: 0, delay: 0, loss: 0 };
/** Bits a second. A voice that nothing holds back takes 64,000 in a browser. */
const WHOLE = 48_000;

const lab = await startCallLab(chromium, { mode: 'p2p-only' });
const walk = callWalk(lab, 'direct');

/** Both listen for ten seconds. `least`: the ms this line takes at least, `most`: what half of all sounds may take at most. */
async function hear(what, people, least, most) {
	let heard;
	for (let i = 0; i < 3; i++) {
		heard = await Promise.all(people.map((one) => one.listens(10_000)));
		if (heard.every(({ middle }) => middle >= least)) break; // sooner than the line can be: the sound card of a busy machine did not keep time
	}
	people.forEach((one, i) => console.log(`        ${what}, ${one.name} hears ${JSON.stringify(heard[i])}`));
	people.forEach((one, i) => {
		assert.ok(heard[i].middle >= least && heard[i].middle < most, `${one.name} hears the other one too late, or nobody can say how late, ${what}: ${JSON.stringify(heard[i])}`);
		assert.ok(heard[i].heard > 20 && heard[i].missing <= 15 && heard[i].silence < 1_000, `for ${one.name} the voice had holes, ${what}: ${JSON.stringify(heard[i])}`);
	});
}
/** Bits a second that the browser wants for this person's voice now. */
const voiceOf = (one) => one.page.evaluate(async () => {
	const stats = await window.__peers.findLast((peer) => peer.connectionState === 'connected').getStats();
	return [...stats.values()].find((one) => one.type === 'outbound-rtp' && one.kind === 'audio').targetBitrate;
});
/** The same over ten seconds, in the middle: a busy machine makes it smaller for a moment too. */
async function usualVoiceOf(one) {
	const seen = [];
	for (let i = 0; i < 9; i++) { seen.push(await voiceOf(one)); await new Promise((resolve) => setTimeout(resolve, 1_100)); }
	return seen.sort((a, b) => a - b)[4];
}
const whole = (one, why) => until(`the voice of ${one.name} is whole ${why}`, async () => { const now = await voiceOf(one); return now >= WHOLE || now; }, 60_000);

try {
	const ann = await walk.person('line_ann', { line: FAR, tones: true }), ben = await walk.person('line_ben', { tones: true }), both = [ann, ben];
	await walk.step('from Thailand to Florida: the whole voice, in good time', async () => {
		await lab.connect(ann, ben);
		for (const one of both) await whole(one, 'on a long line');
		const [voices] = await Promise.all([Promise.all(both.map(usualVoiceOf)), hear('on a long line', both, FAR.delay, 1_000)]);
		both.forEach((one, i) => assert.ok(voices[i] >= WHOLE, `the voice of ${one.name} got smaller on a line that carries it: ${voices[i]}`));
	}, { fresh: false });
	await walk.step('one of them has one bar of signal: after half a minute they hear each other in good time', async () => {
		ann.line.change(ONE_BAR);
		// It takes a moment to notice, what waits in line has to come through, and the browser at the other end keeps a longer
		// reserve for half a minute after words came late.
		await until('half a minute has passed', () => new Promise((resolve) => setTimeout(resolve, 35_000, true)), 60_000);
		const [small] = await Promise.all([usualVoiceOf(ann), hear('on one bar', both, ONE_BAR.delay, 1_800)]);
		assert.ok(small < WHOLE, `the voice of ${ann.name} takes more than this line carries: ${small}`);
	}, { fresh: false });
	await walk.step('the line is good again: the whole voice', async () => {
		ann.line.change(GOOD);
		await whole(ann, 'again');
		await hear('on the good line', both, GOOD.delay, 1_000);
	}, { fresh: false });
	walk.end();
} finally { await lab.stop(); }
