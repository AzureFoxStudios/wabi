// A voice room, locked from device to device (src/lib/callLock/roomLock.ts), in real browser pages with keys of their own, made-up cameras
// and microphones and an empty server. Every message between an app and the server goes through this check: so it sees what stands on
// the line, and can change something there.
//   node scripts/room-lock-browser-smoke.mjs
// WABI_SMOKE_SCREENSHOTS names a folder for pictures of what the screens say. WABI_CALL_TEST_OLD_APP=<frontend folder of an older copy>
// puts that app at Tom's place, who otherwise has a browser that keeps no keys.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { callWalk, startCallLab, until } from './call-lab.mjs';
import { arrives, enough, generation, LOCKED, locked, newest, nothingReadable, oneBitChanged, onTheWay, picture, pieces, readable, shows } from './call-lock-lab.mjs';

const lab = await startCallLab(chromium, { mode: 'wabidb' });
const { step, person, everybody, reconnects, end } = callWalk(lab, 'locked, in a voice room');
const OLDER = Boolean(process.env.WABI_CALL_TEST_OLD_APP);
const inTheOpen = (one) => pieces(one).filter(({ lock, payload }) => payload && !lock);

try {
	const ann = await person('roomlock_ann'), bob = await person('roomlock_bob'), cat = await person('roomlock_cat'), dan = await person('roomlock_dan');
	const team = [ann, bob, cat], tom = await person('roomlock_tom', { old: OLDER });
	if (!OLDER) await tom.context.addInitScript(() => Object.defineProperty(Crypto.prototype, 'subtle', { get: () => undefined }));
	for (const one of everybody) await arrives(one);
	const room = await lab.room(ann, bob, cat, dan, tom);

	const forget = () => { for (const { wire } of everybody) wire.said.length = 0; };
	const enter = async (...people) => { forget(); for (const one of people) await one.enter(room); };
	const leave = async (...people) => { for (const one of people) await one.leave(room); await lab.ended(...people); };
	/** They leave once enough has gone over the line, and nothing of it could be read. */
	const leaveUnread = async (...people) => { await enough(...people); await leave(...people); nothingReadable(...people); };
	const hear = (why, speakers, listeners = speakers) => Promise.all(listeners.flatMap((one) => speakers.filter((other) => other !== one).map((other) => one.hearsInGroup(other, true, why))));

	await step('everybody hears and sees who speaks, also who only listens; the room says that it is locked, and nobody on the line can read it', async () => {
		await enter(ann, bob);
		await cat.call('joinVoiceChannel', room, { listenOnly: true });
		await locked('two who speak, and one who listens', ann, bob, cat);
		await hear('under lock', [ann, bob], team);
		await ann.paint('camera'); await ann.camera();
		for (const one of [bob, cat]) await one.moves(ann, 'camera', 'under lock');
		await ann.paint('screen'); await ann.call('startScreenShare');
		for (const one of [bob, cat]) await one.moves(ann, 'screen', 'under lock', 1);
		await until('cat, who only listens, has the screen and the camera of ann on the call screen', () => cat.page.evaluate(async () => {
			(await import('/src/lib/calling.ts')).openChannelCallPanel();
			const seen = () => ['.cstage-hero-item', '.cstage-tile'].map((what) => document.querySelector(`.call-stage ${what} video`)?.getVideoPlaybackQuality().totalVideoFrames ?? 0), before = seen();
			await new Promise((resolve) => setTimeout(resolve, 500));
			return seen().every((frames, i) => frames > before[i]) || before;
		}));
		await locked('with pictures', ...team);
		await picture(ann, 'room-locked'); await picture(cat, 'room-listens');
		assert.deepEqual(pieces(cat).filter(({ payload }) => payload), [], 'who only listens sends neither sound nor pictures');
		await enough(ann, bob);
		await leave(...team);
		nothingReadable(ann, bob);
		for (const { wire } of everybody) for (const { way, event, data } of wire.said) {
			if (way === 'out' && event === 'call-keys') assert.ok(Object.keys(data.to).length <= 2, 'a key went to more than the two others');
			// What stands in the list goes to the whole server at every mute, so it is a word and never a card.
			for (const one of data?.members ?? []) assert.notEqual(typeof one.lock, 'string', `a card stands in the list of the room (${event})`);
		}
	});
	await step('somebody comes later, and leaves again: each time there are other keys, and everybody goes on hearing everybody', async () => {
		await enter(...team);
		await locked('before', ...team); await hear('before', team);
		const before = team.map(newest), first = team.map(generation);
		await dan.enter(room);
		await locked('with one more', ...team, dan); await hear('with one more', [...team, dan]);
		team.forEach((one, i) => {
			assert.ok(newest(one) > before[i], `${one.name} goes on with the key from before dan came`);
			assert.equal(generation(one), first[i], `${one.name} made a new key for everybody, and a step was enough`);
		});
		await leave(dan);
		await until('everybody has a new key', () => team.every((one, i) => generation(one) > first[i]) || team.map(newest), 30_000);
		await hear('after dan has left', team); await locked('after dan has left', ...team);
		await leaveUnread(...team);
	});
	await step('the line of one of them breaks: it comes back, and is locked', async () => {
		await enter(...team);
		await hear('before', team);
		await reconnects(bob);
		await hear('after it', team); await locked('after it', ...team);
		await leaveUnread(...team);
	});
	await step('what was changed on the way to one of them is not heard there, and all the others go on', async () => {
		await enter(...team);
		await hear('before', team);
		onTheWay(oneBitChanged(ann), bob);
		await bob.hearsInGroup(ann, false, 'with one bit changed');
		await bob.hearsInGroup(cat, true, 'nothing was changed there'); await cat.hearsInGroup(ann, true, 'nothing was changed on that way');
		onTheWay(null, bob);
		await hear('after it', team); await locked('after it', ...team);
		await leave(...team);
	});
	await step('somebody is in the room with two devices: both hear it, and everybody is told', async () => {
		const phone = await person(bob.name, { account: bob.account });
		await arrives(phone);
		await enter(ann, bob, phone);
		await shows(ann, { state: 'locked' }, /roomlock_bob is here on more than one device/, 'bob has two devices in it');
		await hear('bob with one of his two', [ann, bob]); await hear('bob with the other one', [ann, phone]);
		await picture(ann, 'room-two-devices');
		await leaveUnread(ann, bob, phone);
		await phone.context.close(); everybody.splice(everybody.indexOf(phone), 1);
	});

	/** Tom comes into a locked room and leaves it again. `why`, `because`: what the others read until then. */
	const tomComes = async (why, because, name, meanwhile = async () => {}) => {
		await enter(ann, bob);
		await locked('before', ann, bob); await hear('before', [ann, bob]);
		await ann.paint('camera'); await ann.camera();
		await bob.moves(ann, 'camera', 'under lock');
		for (const one of [ann, bob]) assert.deepEqual(inTheOpen(one), [], `${one.name}: something went out in the open before tom came`);
		await tom.enter(room);
		for (const one of [ann, bob]) await shows(one, { state: 'open', why }, because, 'tom is in it');
		await hear('in the open', [ann, bob, tom]);
		await tom.seesInGroup(ann, 'camera', true, 'in the open');
		await until('a picture of ann can be read on the line: so this check would see one', () => pieces(ann).some(readable));
		await picture(ann, name);
		await meanwhile();
		await leave(tom);
		for (const one of [ann, bob]) await shows(one, { state: 'locked' }, LOCKED, 'some time after he has left', 40_000);
		await new Promise((done) => setTimeout(done, 1000)); // what went out in the open until then has gone over the line
		forget();
		await hear('locked again', [ann, bob]); await bob.moves(ann, 'camera', 'locked again');
		await leaveUnread(ann, bob);
	};
	if (!OLDER) await step('somebody whose device can keep no key comes in: the room is open and says because of whom, and is locked again after they have left', () =>
		tomComes('no-key-there', /Server-readable.*roomlock_tom’s device can’t keep a key/s, 'room-no-key', async () => {
			await shows(tom, { state: 'open', why: 'no-key-here' }, /Server-readable.*the room isn’t encrypted while you are in it/s, 'it is his device');
			await picture(tom, 'room-no-key-here');
		}), { limit: 200 });
	await step('somebody with an older app comes in: the same, and they are told what would lock it again', async () => {
		// He says nothing of a lock, as an app from before.
		if (!OLDER) tom.wire.out = (event, data) => { if (!data || typeof data !== 'object' || !('lock' in data)) return undefined; const { lock, ...older } = data; return older; };
		await tomComes('older-app', /Server-readable.*roomlock_tom’s Wabi is older/s, 'room-older-app', async () => {
			const told = tom.wire.said.filter(({ way, event }) => way === 'back' && event === 'join-error').map(({ data }) => data.error);
			assert.equal(told.length, 1, `tom was told ${told.length} times`);
			assert.match(told[0], /only encrypted \(experimental\) while everybody in it has a newer Wabi/);
			await picture(tom, 'room-older-app-there');
		});
	}, { limit: 200 });
} finally { await lab.stop(); }
end();
