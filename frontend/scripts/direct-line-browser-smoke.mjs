// A direct call on one bar of signal: the voice takes less and the pictures give way to it, so that half a minute later both
// hear each other in good time and read why there is no picture. When the line is good again it all comes back by itself. From
// Thailand to Florida the voice is whole all the time.
//   node scripts/direct-line-browser-smoke.mjs
// WABI_CALL_TEST_OLD_APP=<frontend folder of an older copy> puts that app on the good line: its voice and picture stay as they are.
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
	// A line that gets weak all of a sudden may look dead for a moment.
	const stats = await window.__peers.findLast((peer) => ['connected', 'disconnected'].includes(peer.connectionState))?.getStats();
	return [...(stats?.values() ?? [])].find((one) => one.type === 'outbound-rtp' && one.kind === 'audio')?.targetBitrate ?? null;
});
/** The same over ten seconds, in the middle: a busy machine makes it smaller for a moment too. */
async function usualVoiceOf(one) {
	const seen = [];
	for (let i = 0; i < 9; i++) { seen.push(await voiceOf(one)); await new Promise((resolve) => setTimeout(resolve, 1_100)); }
	return seen.sort((a, b) => a - b)[4];
}
/** What comes of the other one's camera now. */
const cameraFor = (one) => one.page.evaluate(async () => {
	const stats = await window.__peers.findLast((peer) => peer.connectionState === 'connected').getStats();
	const { frameWidth = 0, framesPerSecond = 0 } = [...stats.values()].find((one) => one.type === 'inbound-rtp' && one.kind === 'video') ?? {};
	return { width: frameWidth, perSecond: framesPerSecond };
});
const seesAll = (one, why, within) => until(`${one.name} sees the whole picture ${why}`, async () => { const seen = await cameraFor(one); return (seen.width >= 640 && seen.perSecond >= 15) || seen; }, within);
const noPicture = (one) => one.page.locator('.call-stage').getByText('Weak connection: no picture').first();
const whole = (one, why) => until(`the voice of ${one.name} is whole ${why}`, async () => { const now = await voiceOf(one); return now >= WHOLE || now; }, 60_000);

try {
	const old = Boolean(process.env.WABI_CALL_TEST_OLD_APP);
	const ann = await walk.person('line_ann', { line: FAR, tones: true }), ben = await walk.person('line_ben', { tones: true, old }), both = [ann, ben];
	/** Whose voice comes from an app that makes it smaller. */
	const listeners = old ? [ben] : both;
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
		const [small] = await Promise.all([usualVoiceOf(ann), hear('on one bar', listeners, ONE_BAR.delay, 1_800)]);
		assert.ok(small < WHOLE, `the voice of ${ann.name} takes more than this line carries: ${small}`);
	}, { fresh: false });
	await walk.step('the line is good again: the whole voice', async () => {
		ann.line.change(GOOD);
		await whole(ann, 'again');
		await hear('on the good line', both, GOOD.delay, 1_000);
	}, { fresh: false });
	await walk.step('with both cameras on, on one bar: the pictures give way to the voice, and both read why', async () => {
		for (const one of both) { await one.press('openChannelCallPanel'); await one.camera(); }
		for (const one of both) await seesAll(one, 'on the good line', 40_000);
		ann.line.change(ONE_BAR);
		for (const one of old ? [ann] : both) await noPicture(one).waitFor({ timeout: 40_000 });
		await ben.listens(25_000); // what waits in line has to come through, and the other end still keeps its longer reserve
		for (const when of ['on one bar, with cameras', 'on one bar, with cameras, later']) await hear(when, listeners, ONE_BAR.delay, 1_800);
		if (old) await ben.sees(ann, { camera: 'still' }, 'when nothing comes any more');
	}, { fresh: false });
	await walk.step('the line is good again: the pictures come back by themselves', async () => {
		ann.line.change(GOOD);
		for (const one of both) await seesAll(one, 'again', 90_000);
		for (const one of both) await noPicture(one).waitFor({ state: 'hidden' });
		await hear('on the good line, with cameras', both, GOOD.delay, 1_000);
		await ann.hangUp();
	}, { fresh: false });
	if (!old) await walk.step('a browser that makes no voice smaller by itself: the app does it', async () => {
		const cat = await walk.person('line_cat', { line: GOOD, tones: true, voiceStays: true });
		await lab.connect(cat, ben);
		await whole(cat, 'on the good line');
		cat.line.change(ONE_BAR);
		await until('the voice is small', async () => { const now = await voiceOf(cat); return now <= 16_000 || now; }, 30_000);
		await ben.listens(25_000);
		// Half a minute later the app tries whether the whole voice fits again, and then words are late for a moment. A voice that nobody makes smaller comes 3.7 s late here.
		await hear('on one bar, made smaller by the app', [ben], ONE_BAR.delay, 2_800);
		await cat.hangUp();
	}, { fresh: false });
	walk.end();
} finally { await lab.stop(); }
