// The call of a group, locked from device to device (src/lib/callLock/groupLock.ts): over the server and directly, in real browser
// pages with keys of their own, made-up cameras and microphones and an empty server. Every message between an app and the server goes
// through this check: so it sees what stands on the line, and can change something there.
//   node scripts/group-lock-browser-smoke.mjs
// WABI_SMOKE_SCREENSHOTS names a folder for pictures of what the screens say. WABI_CALL_TEST_OLD_APP=<frontend folder of an older copy>
// puts that app at Tom's place, who otherwise has a browser that keeps no keys.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { callWalk, startCallLab, until } from './call-lab.mjs';
import { enough, listensIn, locked, lockOf, madeUp, MEDIA, nothingReadable, onTheWay, OPEN, picture, pieces, press, readable, route, shows } from './call-lock-lab.mjs';

const lab = await startCallLab(chromium, { mode: 'wabidb' });
const { step, person, everybody, state, ringing, decline, reconnects, end } = callWalk(lab, 'locked, in a group');
const OLDER = Boolean(process.env.WABI_CALL_TEST_OLD_APP);
const GROUP = 'Lock group', TELLS = ['group-call-started', 'group-call-admitted'];
const later = (seconds) => new Promise((resolve) => setTimeout(resolve, seconds * 1000));

/** The number of the key that a piece is locked with (RFC 9605, 4.3). Sixteen steps of one key make a generation. */
const keyOf = ({ payload }) => {
	const bytes = Buffer.from(payload, 'base64'), short = (bytes[0] >> 4) & 7;
	return bytes[0] & 0x80 ? bytes.readUIntBE(1, short + 1) : short;
};
const newest = (one) => keyOf(pieces(one).findLast(({ lock, payload }) => lock === 1 && payload));
const generation = (one) => newest(one) >> 4;
const from = (data, one) => String(data.userId ?? data.senderId).replace(/^user-/, '') === String(one.account.id);
/** How many of the others this one has a connection to, from browser to browser. */
const straight = (one) => one.page.evaluate(() => window.__peers.filter((pc) => pc.connectionState === 'connected').length);

try {
	const ann = await person('grouplock_ann'), bob = await person('grouplock_bob'), cat = await person('grouplock_cat'), dan = await person('grouplock_dan');
	const team = [ann, bob, cat], tomsAccount = await lab.api.register('grouplock_tom');
	const arrives = async (one) => {
		await listensIn(one);
		// All made-up microphones tick alike. What comes straight from the others the browser takes for an echo, and mutes the own one.
		await one.page.evaluate(async () => (await import('/src/lib/mediaRuntime.ts')).setAudioProcessingMode('studio'));
	};
	for (const one of everybody) await arrives(one);
	const { channelId } = await ann.request('create-group', { groupName: GROUP, userIds: [bob.stable, cat.stable, dan.stable, `user-${tomsAccount.id}`] }, 'group-operation-result');
	const has = (one) => until(`${one.name} has the group`, () => one.page.evaluate(async (id) => {
		let list; (await import('/src/lib/channelStore.ts')).channels.subscribe((next) => { list = next; })();
		return list.some((channel) => channel.id === id);
	}, channelId));
	for (const one of everybody) await has(one);

	const comes = (one, video = false) => one.call('startGroupCall', channelId, GROUP, video);
	/** This one calls the group. These answer, and whoever else it rings at does not. */
	const meets = async (one, others, video = false) => {
		for (const { wire } of everybody) wire.said.length = 0;
		await comes(one, video);
		for (const other of everybody) if (other !== one) {
			// Answered on one device, it no longer rings on the others of the same account.
			if (!others.includes(other) && others.some(({ stable }) => stable === other.stable)) continue;
			await ringing(other, one); await (others.includes(other) ? other.answer() : decline(other));
		}
	};
	const over = async (...people) => { for (const one of people) await one.hangUp(); await lab.ended(...people); onTheWay(null, ...everybody); };
	/** They hang up once enough has gone over the line, and nothing of it could be read. */
	const overUnread = async (...people) => { await enough(...people); await over(...people); nothingReadable(...people); };
	const hear = (why, ...people) => Promise.all(people.flatMap((one) => people.filter((other) => other !== one).map((other) => one.hearsInGroup(other, true, why))));

	await step('over the server: everybody hears and sees everybody, the call says that it is locked, and nobody on the line can read it', async () => {
		await meets(ann, [bob, cat], true);
		await locked('a call of three', ...team);
		await hear('under lock', ...team);
		for (const [one, other] of [[ann, bob], [bob, cat], [cat, ann]]) await one.seesInGroup(other, 'camera', true, 'under lock');
		await ann.paint('screen'); await ann.call('startScreenShare');
		for (const one of [bob, cat]) await one.seesInGroup(ann, 'screen', true, 'under lock');
		await locked('with a screen', ...team);
		await picture(ann, 'group-locked');
		await overUnread(...team);
		// How a sound began goes along with the keys. Nothing of that is in the open either.
		for (const { wire } of team) for (const { event, data } of wire.said) if (event === 'call-keys') {
			const all = Object.values(data.to ?? { words: data.words }).flatMap(({ begins = [] }) => begins);
			assert.ok(all.every(({ lock }) => lock === 1), 'how a sound began stands on the line in the open');
		}
	});
	await step('somebody comes later, and leaves again: each time there are other keys, and everybody goes on hearing everybody', async () => {
		await meets(ann, [bob, cat]);
		await locked('before', ...team); await hear('before', ...team);
		const before = team.map(newest), first = team.map(generation);
		await comes(dan);
		await locked('with one more', ...team, dan); await hear('with one more', ...team, dan);
		team.forEach((one, i) => {
			assert.ok(newest(one) > before[i], `${one.name} goes on with the key from before dan came`);
			assert.equal(generation(one), first[i], `${one.name} made a new key for everybody, and a step was enough`);
		});
		await dan.hangUp(); await lab.ended(dan);
		await until('everybody has a new key', () => team.every((one, i) => generation(one) > first[i]) || team.map(newest), 10_000);
		await hear('after dan has left', ...team); await locked('after dan has left', ...team);
		await overUnread(...team);
	});
	await step('the line of one of them breaks: it comes back, and is locked', async () => {
		await meets(ann, [bob, cat]);
		await hear('before', ...team);
		await reconnects(bob);
		await hear('after it', ...team); await locked('after it', ...team);
		await overUnread(...team);
	});
	await step('what was changed on the way to one of them is not heard there, and all the others go on', async () => {
		await meets(ann, [bob, cat]);
		await hear('before', ...team);
		onTheWay((event, data) => {
			if (event !== MEDIA || data.lock !== 1 || !data.payload || !from(data, ann)) return undefined;
			const bytes = Buffer.from(data.payload, 'base64');
			bytes[bytes.length >> 1] ^= 1;
			return { ...data, payload: bytes.toString('base64') };
		}, bob);
		await bob.hearsInGroup(ann, false, 'with one bit changed');
		await bob.hearsInGroup(cat, true, 'nothing was changed there'); await cat.hearsInGroup(ann, true, 'nothing was changed on that way');
		onTheWay(null, bob);
		await hear('after it', ...team); await locked('after it', ...team);
		await over(...team);
	});
	await step('a device with other keys than before: it is left out, the call says so and goes on without it', async () => {
		const hello = JSON.stringify({ hello: await madeUp(bob, `channel:${channelId}`) });
		onTheWay((event, data) => {
			if (event === 'group-call-participant-joined' && from(data, bob)) return { ...data, lock: hello };
			return TELLS.includes(event) ? { ...data, with: data.with.map(([user, socket, card]) => [user, socket, user === bob.stable ? hello : card]) } : undefined;
		}, ann);
		await meets(ann, [bob, cat]);
		await shows(ann, { state: 'left-out' }, /grouplock_bob’s key didn’t check out/, 'the keys of bob are others than before');
		await hear('without bob', ann, cat); await hear('the two', bob, cat);
		await ann.hearsInGroup(bob, false, 'left out'); await bob.hearsInGroup(ann, false, 'left out');
		await picture(ann, 'group-left-out');
		await shows(bob, { state: 'missing' }, /grouplock_ann’s key isn’t coming/, 'ann gives him none', 40_000);
		await picture(bob, 'group-missing');
		await over(...team);
	});
	await step('straight from browser to browser: every connection is signed for, and the call is locked', async () => {
		await route('p2p-only', ...team);
		await meets(ann, [bob, cat]);
		await until('everybody has a connection to both of the others', async () => { const all = await Promise.all(team.map(straight)); return all.every((many) => many === 2) || all; });
		await locked('directly', ...team); await hear('directly', ...team);
		const said = team.flatMap(({ wire }) => wire.said.filter(({ way }) => way === 'out')).flatMap(({ data }) => [data?.offer, data?.answer]).filter((one) => one?.sdp);
		assert.ok(said.length >= 6 && said.every(({ lock }) => lock?.sig), `${said.filter(({ lock }) => !lock?.sig).length} of ${said.length} descriptions have no signature`);
		await over(...team);
	});
	await step('the end of a connection was changed on the way: that one is not used, and the two hear each other over the server', async () => {
		await route('auto', ...team);
		onTheWay((event, data) => {
			const what = ['offer', 'answer'].find((one) => data?.[one]?.sdp);
			if (!what || !from(data, ann)) return undefined;
			return { ...data, [what]: { ...data[what], sdp: data[what].sdp.replace(/(a=fingerprint:\S+ )(..)/g, (all, before, two) => before + (two === 'AA' ? 'AB' : 'AA')) } };
		}, bob);
		await meets(ann, [bob, cat]);
		await until('cat has a connection to both of the others', async () => await straight(cat) === 2 || straight(cat));
		await later(5);
		assert.deepEqual(await Promise.all(team.map(straight)), [1, 1, 2], 'connections from browser to browser of ann, bob and cat');
		await hear('all the same', ...team); await locked('all the same', ...team);
		await overUnread(...team);
		await route('wabidb', ...team);
	});
	await step('somebody is in the call with two devices: both hear it, and everybody is told', async () => {
		const phone = await person(bob.name, { account: bob.account });
		await arrives(phone); await has(phone);
		await meets(ann, [bob, cat]);
		await state(phone, { incoming: null }, 'bob has answered on the other one');
		await comes(phone);
		for (const one of [ann, cat]) await shows(one, { state: 'locked' }, /grouplock_bob is here on more than one device/, 'bob has two devices in it');
		await hear('bob with one of his two', ann, bob, cat); await hear('bob with the other one', ann, phone, cat);
		await picture(ann, 'group-two-devices');
		await overUnread(...team, phone);
		await phone.context.close(); everybody.splice(everybody.indexOf(phone), 1);
	});
	await step('a device that can keep no key does not come into a locked call, and reads why', async () => {
		const tom = await person('grouplock_tom', { account: tomsAccount, old: OLDER });
		if (!OLDER) await tom.context.addInitScript(() => Object.defineProperty(Crypto.prototype, 'subtle', { get: () => undefined }));
		await arrives(tom); await has(tom);
		await meets(ann, [bob, cat]);
		await hear('before', ...team);
		await comes(tom).catch(() => undefined);
		await state(tom, { inCall: false, microphone: 0, ...(OLDER ? {} : { notice: /can’t keep a key, so it can’t join/ }) }, 'he is not let in');
		await picture(tom, 'group-not-let-in');
		await locked('all the time', ...team); await hear('all the time', ...team);
		await overUnread(...team);
	});
	await step('somebody with an older app began the call: it asks where the group was locked before, then it is open and says because of whom, and locks itself after they have left', async () => {
		const tom = everybody.find(({ account }) => account === tomsAccount);
		// He says nothing of a lock, as an app from before.
		if (!OLDER) tom.wire.out = (event, data) => { if (!data || typeof data !== 'object' || !('lock' in data)) return undefined; const { lock, ...older } = data; return older; };
		await meets(tom, [ann, bob], true);
		for (const one of [ann, bob]) await shows(one, { state: 'ask', why: 'older-app' }, /grouplock_tom’s Wabi is older.*Talk anyway/s, 'an older app is in it');
		for (const one of [ann, bob]) await one.hearsInGroup(tom, false, 'while it asks');
		await picture(ann, 'group-asks');
		for (const one of [ann, bob]) assert.deepEqual(pieces(one).filter(({ lock }) => !lock), [], `${one.name}: something went out in the open`);
		for (const one of [ann, bob]) await press(one, 'Talk anyway');
		for (const one of [ann, bob]) await shows(one, { state: 'open', why: 'older-app' }, OPEN, 'after they said so');
		await hear('in the open', tom, ann, bob);
		await picture(ann, 'group-open');
		await until('a picture of ann can be read on the line: so this check would see one', () => pieces(ann).some(readable));
		await tom.hangUp(); await lab.ended(tom);
		assert.equal((await lockOf(ann)).state, 'open', 'he may be back in a moment');
		for (const one of [ann, bob]) await shows(one, { state: 'locked' }, /Experimental encryption/, 'some time after he has left', 70_000);
		await later(1); // what went out in the open until then has gone over the line
		for (const { wire } of [ann, bob]) wire.said.length = 0;
		await hear('locked by now', ann, bob);
		await overUnread(ann, bob);
	}, { limit: 240 });
} finally { await lab.stop(); }
end();
