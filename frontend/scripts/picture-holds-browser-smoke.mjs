// The picture in a call that goes through the server, as the others get it: it goes on when its owner looks
// at another tab, keeps its shape, is there at once for somebody who comes later, comes back after a lost
// connection, and nobody is left looking at an old one without a word.
//   node scripts/picture-holds-browser-smoke.mjs
// WABI_CALL_TEST_OLD_APP=<frontend folder of an older copy> puts that app on the other side, for steps of their own.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { callWalk, startCallLab, until } from './call-lab.mjs';

const lab = await startCallLab(chromium, { mode: 'wabidb', hiding: true });
const walk = callWalk(lab, 'voice room, through the server');
const IN_THE_ROOM = { inCall: true, mode: 'channel', connection: 'connected' };
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A picture of paintIn that is not pressed out of shape. */
const inShape = (one, other, upright, why) => until(`${one.name} sees ${upright ? 'an upright' : 'a wide'} picture in its own shape, ${why}`, async () => {
	const seen = await one.picture(other);
	return Boolean(seen?.square && Math.abs(seen.square - 1) < 0.15 && (seen.height > seen.width) === upright) || seen;
}, 20_000);

/** People do not update at the same moment: an app from before all this is in the same room. */
async function withOlderApp() {
	const ann = await walk.person('picture_ann', { line: {} }), old = await walk.person('picture_old', { old: true });
	const room = await lab.room(ann, old);
	for (const one of [ann, old]) { await one.enter(room); await walk.state(one, IN_THE_ROOM, 'in the room'); }
	await walk.step('an older app shows the camera of a new one, turned as well, and nothing of it ends by itself', async () => {
		await ann.paint('camera', { width: 360, height: 640 });
		await ann.camera();
		await inShape(old, ann, true, 'held upright');
		await ann.paint('camera', { width: 640, height: 360 });
		await inShape(old, ann, false, 'after it was turned');
		await old.camera();
		for (let i = 0; i < 4; i++) { await old.moves(ann, 'camera', 'with both cameras on'); await ann.moves(old, 'camera', 'with both cameras on'); }
	}, { fresh: false });
	await walk.step('an older app keeps the voice and a picture when the line of the new one gets weak, and gets all of it back', async () => {
		await ann.stampVoice();
		ann.line.change({ up: 240 });
		await until('the voice comes on time', async () => { const late = await old.voiceLate(4000); return (late.pieces > 60 && late.middle < 400) || late; }, 40_000);
		await old.moves(ann, 'camera', 'on a weak line', 1);
		ann.line.change({ up: 130 });
		await wait(8000);
		ann.line.change({ up: 0 });
		await until('the whole picture is back', async () => { const seen = await old.picture(ann); return (seen?.perSecond > 10 && seen.square && Math.abs(seen.square - 1) < 0.15) || seen; }, 60_000);
	}, { fresh: false });
	await walk.step('switched off is off, on both sides', async () => {
		await ann.camera(); await old.camera();
		for (const [one, other] of [[ann, old], [old, ann]]) await until(`${one.name} has no picture of ${other.name} any more`, async () => (await one.picture(other, 'camera', 200)) === null || 'still there', 15_000);
	}, { fresh: false });
	await walk.step('screens both ways, and one that stands still', async () => {
		await old.call('startScreenShare');
		await ann.moves(old, 'screen', 'from the older app', 2);
		await old.call('stopScreenShare');
		await ann.paint('screen', { width: 1280, height: 720, still: true });
		await ann.call('startScreenShare');
		await until('the still screen is there', async () => { const seen = await old.picture(ann, 'screen', 400); return Boolean(seen?.width && seen.height) || seen; }, 20_000);
		await ann.call('stopScreenShare');
	});
}

async function everybodyNew() {
	const ann = await walk.person('picture_ann'), ben = await walk.person('picture_ben', { line: {} });
	const room = await lab.room(ann, ben);
	/** Everybody given is in the room, and nobody else, with cameras and screens off. */
	const together = async (...people) => {
		for (const one of [ann, ben]) if ((await one.state()).inCall) await one.leave(room);
		for (const one of people) { await one.enter(room); await walk.state(one, IN_THE_ROOM, 'in the room'); }
	};

	await walk.step('the camera goes on while its owner looks at another tab', async () => {
		await together(ann, ben);
		await ben.camera();
		await ann.moves(ben, 'camera', 'before anybody looks away');
		await ben.hide();
		try { await wait(2500); await ann.moves(ben, 'camera', 'behind another tab'); }
		finally { await ben.show(); }
		await ben.camera();
	});

	await walk.step('so does a shared screen', async () => {
		await together(ann, ben);
		await ben.call('startScreenShare');
		await ann.moves(ben, 'screen', 'before anybody looks away');
		await ben.hide();
		try { await wait(2500); await ann.moves(ben, 'screen', 'behind another tab'); }
		finally { await ben.show(); }
		await ben.call('stopScreenShare');
	});

	await walk.step('a phone held upright, and turned during the call', async () => {
		await together(ann, ben);
		await ben.paint('camera', { width: 360, height: 640 });
		await ben.camera();
		await inShape(ann, ben, true, 'held upright');
		await ben.paint('camera', { width: 640, height: 360 });
		await inShape(ann, ben, false, 'after it was turned');
		await ben.camera();
	});

	await walk.step('somebody who comes later sees a shared screen that stands still', async () => {
		await together(ben);
		await ben.paint('screen', { width: 1280, height: 720, still: true });
		await ben.call('startScreenShare');
		await wait(4000);
		await ann.enter(room);
		const began = Date.now();
		await until('the still screen is there', async () => { const seen = await ann.picture(ben, 'screen', 300); return Boolean(seen?.green && Math.abs(seen.square - 1) < 0.1) || seen; }, 15_000);
		console.log(`        there after ${((Date.now() - began) / 1000).toFixed(1)} s`);
		assert.ok(Date.now() - began < 5000, 'the still screen came too late');
		await ben.call('stopScreenShare');
	});

	await walk.step('the camera comes back after the connection broke', async () => {
		await together(ann, ben);
		await ben.camera();
		await ann.moves(ben, 'camera', 'before the connection breaks');
		await walk.reconnects(ben);
		await walk.state(ben, IN_THE_ROOM, 'back in the room');
		await ann.moves(ben, 'camera', 'after the connection broke');
		await walk.state(ben, { videoOff: false }, 'with the camera on');
		await ben.camera();
	});

	await walk.step('a camera that stops by itself is off for everybody', async () => {
		await together(ann, ben);
		await ben.camera();
		await ann.moves(ben, 'camera', 'before the camera is pulled out');
		await ben.page.evaluate(async () => {
			const { localStream } = await import('/src/lib/calling.ts');
			let stream; localStream.subscribe((now) => { stream = now; })();
			for (const track of stream.getVideoTracks()) { track.stop(); track.dispatchEvent(new Event('ended')); }
		});
		await walk.state(ben, { videoOff: true }, 'after the camera was pulled out');
		await until('the old picture is gone', async () => (await ann.picture(ben, 'camera', 200)) === null || 'still there', 10_000);
	});

	await walk.step('no old picture without a word when nothing comes any more', async () => {
		await together(ann, ben);
		await ben.camera();
		await ann.moves(ben, 'camera', 'before the line dies');
		await ann.press('openChannelCallPanel');
		ben.line.change({ dead: true });
		try { await ann.page.getByText('No picture is coming').first().waitFor({ timeout: 12_000 }); }
		finally { ben.line.change({ dead: false }); }
		await ann.moves(ben, 'camera', 'after the line is back');
		await ann.page.getByText('No picture is coming').first().waitFor({ state: 'hidden' });
	});
}

try {
	await (process.env.WABI_CALL_TEST_OLD_APP ? withOlderApp() : everybodyNew());
	walk.end();
} finally { await lab.stop(); }
