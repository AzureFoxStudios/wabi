// Calls of two, locked from device to device (src/lib/callLock/callLock.ts): over the server and directly, in real browser pages
// with keys of their own, made-up cameras and microphones and an empty server. Every message between an app and the server goes
// through this check: so it sees what stands on the line, and can lose or change something there.
//   node scripts/call-lock-browser-smoke.mjs
// WABI_SMOKE_SCREENSHOTS names a folder for pictures of what the screens say.
// WABI_CALL_TEST_OLD_APP=<frontend folder of a copy from before the lock> puts that app on the other side, for steps of their own.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { callWalk, startCallLab, until } from './call-lab.mjs';

const lab = await startCallLab(chromium, { mode: 'wabidb' });
const walk = callWalk(lab, 'locked'), { person, state, reconnects, end } = walk;
const pictures = process.env.WABI_SMOKE_SCREENSHOTS;
const DESKTOP = { width: 1280, height: 800 }, PHONE = { width: 390, height: 844 };
const MEDIA = 'wabidb-media';

/** Everything between this person's app and the server. `line.said`: what has gone over it. `line.out` and `line.back` may hand on
 *  something else than what came, or null: then it gets lost. */
async function listensIn(one) {
	const line = { said: [], out: null, back: null };
	const pass = (to, way) => (message) => {
		const found = typeof message === 'string' && /^(42\d*)(\[.*)$/s.exec(message);
		if (!found) { to.send(message); return; }
		const [event, data, ...rest] = JSON.parse(found[2]);
		line.said.push({ way, event, data });
		const other = line[way]?.(event, data);
		if (other === null) return;
		to.send(other === undefined ? message : found[1] + JSON.stringify([event, other, ...rest]));
	};
	await one.page.routeWebSocket(/\/socket\.io\//, (app) => {
		const server = app.connectToServer();
		app.onMessage(pass(server, 'out'));
		server.onMessage(pass(app, 'back'));
	});
	await one.page.reload();
	await one.ready();
	return one.wire = line;
}

/** What this person's app has sent of its calls. What comes back may be older: the server keeps how a sound began. */
const pieces = ({ wire }) => wire.said.filter(({ way, event }) => way === 'out' && event === MEDIA).map(({ data }) => data);
/** A full VP8 picture has these three bytes after the first three: whoever can read a picture finds them there (RFC 6386, 9.1). */
const readable = (piece) => Boolean(piece.payload) && Buffer.from(piece.payload, 'base64').subarray(3, 6).equals(Buffer.from([0x9d, 0x01, 0x2a]));
const sealed = (one) => pieces(one).filter(({ lock, payload }) => lock === 1 && payload).length;
/** With fewer under lock on the line it says little that nothing could be read there. */
const ENOUGH = 20;
const enough = (...people) => Promise.all(people.map((one) => until(`${one.name}: enough has gone over the line`, () => sealed(one) > ENOUGH || sealed(one))));
function nothingReadable(...people) {
	for (const one of people) {
		const all = pieces(one), open = all.filter((piece) => !piece.lock && piece.here !== 'gone');
		assert.ok(sealed(one) > ENOUGH, `${one.name}: only ${sealed(one)} of ${all.length} pieces went over the line under lock`);
		assert.deepEqual(open.slice(0, 3), [], `${one.name}: ${open.length} of ${all.length} pieces went over the line in the open`);
		assert.equal(all.filter(readable).length, 0, `${one.name}: a picture could be read on the line`);
	}
}

/** In the open went out that they are here, or hang up, and no more. */
const onlyHere = (one) => assert.deepEqual(pieces(one).filter(({ lock, here, payload, kind, seq, ended, sessionId, ...more }) => !lock && here !== 'gone' && (!here || payload || Object.keys(more).length)), [],
	`${one.name}: something went out in the open`);

/** What the call says about its lock: on the inside, and on the screen. */
const lockOf = (one) => one.page.evaluate(async () => {
	let views;
	(await import('/src/lib/callingStateStores.ts')).callLockViews.subscribe((all) => { views = all; })();
	return Object.values(views)[0] ?? null;
});
const shows = (one, wanted, words, why, timeout) => until(`${one.name}: the call is ${JSON.stringify(wanted)}, ${why}`, async () => {
	const now = await lockOf(one);
	if (now?.state !== wanted.state || (wanted.why && now.why !== wanted.why)) return now;
	await one.press('openChannelCallPanel');
	const said = await one.page.locator('.call-lock-line').innerText();
	return words.test(said) || said;
}, timeout);
const LOCKED = /Experimental encryption/, OPEN = /Server-readable/;
const locked = (why, ...people) => Promise.all(people.map((one) => shows(one, { state: 'locked' }, LOCKED, why)));
const hear = async (why, one, other) => { await one.sees(other, { sound: true }, why); await other.sees(one, { sound: true }, why); };
const silent = async (why, one, other) => { await one.sees(other, { sound: false, camera: 'none' }, why); await other.sees(one, { sound: false, camera: 'none' }, why); };
const route = (mode, ...people) => Promise.all(people.map(({ page }) => page.evaluate(async (mode) => (await import('/src/lib/mediaRuntime.ts')).setCallTransportMode(mode), mode)));
const press = (one, label) => one.page.locator('.call-lock-line').getByRole('button', { name: label }).click();
/** From now on the line of these people gives on what this makes of it. */
const onTheWay = (change, ...people) => { for (const { wire } of people) wire.back = change; };
/** Each step begins with lines that change nothing, also after one that failed half way. */
const step = (what, act) => walk.step(what, () => { onTheWay(null, ...walk.everybody.filter(({ wire }) => wire)); return act(); });
const calls = async (one, other, video = true) => {
	for (const { wire } of [one, other]) if (wire) wire.said.length = 0;
	await one.ring(other, video);
	await other.answer();
};
const closes = async (one) => { await one.context.close(); walk.everybody.splice(walk.everybody.indexOf(one), 1); };
const over = async (one, other) => { await one.hangUp(); await lab.ended(one, other); onTheWay(null, ...[one, other].filter(({ wire }) => wire)); };
/** They hang up once enough has gone over the line, and nothing of it could be read. */
const overUnread = async (one, other) => { await enough(one, other); await over(one, other); nothingReadable(one, other); };

/** The messages in which the two devices say something about themselves before the call. An older server leaves it out. */
const CARDS = ['call-incoming', 'call-accepted'];
const withoutCard = ({ lock, ...data }) => data;
/** Another device than the one it says it is: its number, and keys made just now. */
const madeUp = (one, other) => one.page.evaluate(async ({ me, other }) => {
	const from = (path) => import(/* @vite-ignore */ `/src/lib/${path}.ts`);
	const [{ makeHello }, { callDevice }, { newKeyPair, publicBytes }, { toBase64, utf8 }, { wabidbDmSessionKey }] =
		await Promise.all(['callLock/callKeys', 'e2ee', 'callLock/hpke', 'callLock/bytes', 'callSessionTypes'].map(from));
	const how = { name: 'ECDSA', namedCurve: 'P-256', hash: 'SHA-256' }, pair = await crypto.subtle.generateKey(how, true, ['sign', 'verify']);
	const device = { ...(await callDevice()).device, sign: toBase64(await publicBytes(pair.publicKey)) };
	const sign = async (text) => toBase64(new Uint8Array(await crypto.subtle.sign(how, pair.privateKey, utf8(`wabi-call-v1|${text}`))));
	return makeHello(wabidbDmSessionKey(me, other), me, { device, sign }, toBase64(await publicBytes((await newKeyPair()).publicKey)));
}, { me: one.stable, other: other.stable });

async function picture(one, name) {
	if (!pictures) return;
	for (const [size, viewport] of [['desktop', DESKTOP], ['phone', PHONE]]) for (const theme of ['wabi-ink', 'light']) {
		await one.page.setViewportSize(viewport);
		await one.page.evaluate(async (theme) => (await import('/src/lib/theme/themeStore.ts')).themeStore.setThemeId(theme), theme);
		await one.page.waitForTimeout(700);
		await one.page.screenshot({ path: join(pictures, `${name}-${size}-${theme}.png`) });
	}
	await one.page.setViewportSize(DESKTOP);
}

try {
	const ann = await person('lock_ann'), bob = await person('lock_bob');
	await listensIn(ann); await listensIn(bob);

	await step('over the server: both hear and see each other, the call says that it is locked, and nobody on the line can read it', async () => {
		await calls(ann, bob);
		await locked('a call over the server', ann, bob);
		await hear('under lock', ann, bob);
		await ann.sees(bob, { camera: 'moving' }, 'under lock'); await bob.sees(ann, { camera: 'moving' }, 'under lock');
		await state(ann, { route: 'wabidb' }, 'a call over the server');
		await picture(ann, 'locked');
		await ann.press('dismissChannelCallPanel');
		await picture(ann, 'locked-small');
		await ann.page.evaluate(async () => (await import('/src/lib/workspaceNavigationState.ts')).selectWorkspaceView('voice'));
		await picture(ann, 'locked-calls-page');
		await overUnread(ann, bob);
	});
	await step('directly: locked as well, and a screen with it', async () => {
		await route('p2p-only', ann, bob);
		await calls(ann, bob);
		await locked('a direct call', ann, bob);
		await hear('directly', ann, bob);
		await state(ann, { route: 'p2p' }, 'a direct call');
		await ann.paint('screen'); await ann.call('startScreenShare');
		await bob.sees(ann, { screen: true }, 'directly');
		await locked('with a screen', ann, bob);
		await over(ann, bob);
	});
	await step('no way from device to device: it goes on over the server, still locked', async () => {
		await route('auto', ann, bob);
		for (const one of [ann, bob]) await one.apart(true);
		await calls(ann, bob);
		await until('ann gets there over the server', async () => (await ann.state()).route === 'wabidb', 60_000);
		await locked('after the change', ann, bob);
		await hear('after the change', ann, bob);
		await overUnread(ann, bob);
		for (const one of [ann, bob]) await one.apart(false);
		await route('wabidb', ann, bob);
	});
	await step('a line that breaks comes back locked', async () => {
		// Another tab keeps bob present, as his old connection does until the server notices.
		const tab = await person(bob.name, { account: bob.account });
		await calls(ann, bob);
		await hear('before', ann, bob);
		await reconnects(bob);
		await hear('after it', ann, bob);
		await locked('after it', ann, bob);
		await overUnread(ann, bob);
		await closes(tab);
	});
	await step('what was changed on the way is neither heard nor seen, and the call goes on', async () => {
		await calls(ann, bob);
		await locked('before', ann, bob); await hear('before', ann, bob);
		onTheWay((event, data) => {
			if (event !== MEDIA || data.lock !== 1 || !data.payload) return undefined;
			const bytes = Buffer.from(data.payload, 'base64');
			bytes[bytes.length >> 1] ^= 1;
			return { ...data, payload: bytes.toString('base64') };
		}, bob);
		await bob.sees(ann, { sound: false }, 'with one bit changed');
		await ann.sees(bob, { sound: true }, 'nothing was changed on this way');
		onTheWay(null, bob);
		await hear('after it', ann, bob);
		await locked('after it', ann, bob);
		await over(ann, bob);
	});
	await step('keys of somebody else: the call ends, and says why', async () => {
		const hello = await madeUp(bob, ann);
		onTheWay((event, data) => {
			if (event === MEDIA && data.lock?.hello) return { ...data, lock: { hello } };
			return CARDS.includes(event) ? { ...data, lock: JSON.stringify({ hello }) } : undefined;
		}, ann);
		await calls(ann, bob);
		await state(ann, { notice: /the key from the other side/ }, 'the keys of this device are others than before');
		await picture(ann, 'wrong');
		await lab.ended(ann, bob);
		onTheWay(null, ann);
	});
	await step('directly, with the end of a connection that is not theirs: the call ends, and says why', async () => {
		await route('p2p-only', ann, bob);
		onTheWay((event, data) => (event === 'call-offer' && data.offer?.sdp
			? { ...data, offer: { ...data.offer, sdp: data.offer.sdp.replace(/(a=fingerprint:\S+ )(..)/g, (all, before, two) => before + (two === 'AA' ? 'AB' : 'AA')) } } : undefined), bob);
		await calls(ann, bob);
		await state(bob, { notice: /the key from the other side/ }, 'the fingerprint was changed');
		await lab.ended(ann, bob);
		onTheWay(null, bob);
		await route('wabidb', ann, bob);
	});
	await step('an app that says nothing of a lock, where calls were locked before: it asks first, and nothing goes out until then', async () => {
		onTheWay((event, data) => (event === MEDIA && data.lock ? null : CARDS.includes(event) ? { ...data, lock: null } : undefined), ann, bob);
		await calls(ann, bob);
		for (const one of [ann, bob]) await shows(one, { state: 'ask', why: 'older-app' }, /Talk anyway/, 'no lock on the other side');
		await silent('while it asks', ann, bob);
		await picture(ann, 'asks');
		await ann.press('dismissChannelCallPanel');
		await picture(ann, 'asks-small');
		for (const one of [ann, bob]) onlyHere(one);
		await ann.press('openChannelCallPanel');
		for (const one of [ann, bob]) await press(one, 'Talk anyway');
		for (const one of [ann, bob]) await shows(one, { state: 'open' }, OPEN, 'after they said so');
		await hear('in the open', ann, bob);
		await picture(ann, 'open');
		await ann.press('dismissChannelCallPanel');
		await picture(ann, 'open-small');
		await over(ann, bob);
	});
	await step('keys that do not come: it says so, and trying again brings them', async () => {
		onTheWay((event, data) => (event === MEDIA && typeof data.lock === 'object' ? null : CARDS.includes(event) ? withoutCard(data) : undefined), ann, bob);
		await calls(ann, bob);
		for (const one of [ann, bob]) await shows(one, { state: 'missing' }, /key isn’t coming/, 'their keys got lost', 40_000);
		await silent('without keys', ann, bob);
		await picture(ann, 'missing');
		// Pressed while they still get lost: the app goes on asking by itself, and the button is gone as soon as they are there.
		await press(ann, 'Try again');
		await until('ann waits for them once more', async () => { const { state } = await lockOf(ann); return state === 'waiting' || state; });
		onTheWay(null, ann, bob);
		await locked('after trying again', ann, bob);
		await hear('after trying again', ann, bob);
		await overUnread(ann, bob);
	});
	await step('somebody who wants to be asked about new devices: nothing is heard until they say yes', async () => {
		await ann.page.evaluate(async () => (await import('/src/lib/dm/dmSendPreferences.ts')).setDmAutoUpdateKeys(false));
		const phone = await person(bob.name, { account: bob.account });
		await listensIn(phone);
		await calls(ann, phone);
		await shows(ann, { state: 'new-device' }, /a device you haven’t talked to/, 'a device of bob that she has never met');
		await silent('before she says yes', ann, phone);
		await picture(ann, 'new-device');
		await press(ann, 'Accept');
		await locked('after she said yes', ann, phone);
		await hear('after she said yes', ann, phone);
		await overUnread(ann, phone);
		await calls(ann, phone);
		await locked('the next time nobody asks', ann, phone);
		await over(ann, phone);
		await closes(phone);
	});
	await step('a browser that keeps no keys: the call is open, and says whose device it is', async () => {
		const cid = await person('lock_cid');
		await cid.context.addInitScript(() => Object.defineProperty(Crypto.prototype, 'subtle', { get: () => undefined }));
		await listensIn(cid);
		await calls(ann, cid);
		await shows(cid, { state: 'open', why: 'no-key-here' }, /This device can’t keep a key/, 'without keys');
		await shows(ann, { state: 'open', why: 'no-key-there' }, /lock_cid’s device can’t keep a key/, 'without keys over there');
		await hear('in the open', ann, cid);
		assert.ok(pieces(ann).some(readable), 'in the open a picture can be read on the line: so this check would see one');
		await over(ann, cid);
	});
	if (process.env.WABI_CALL_TEST_OLD_APP) {
		const old = await person('lock_old', { old: true });
		/** What that app has made of what came: voices, pictures, and faults. */
		const made = () => old.page.evaluate(() => {
			const { relays: [relay] = [], video } = window.__wabiCallDiagnostics?.() ?? {};
			return relay ? { came: relay.recvEnvelopes, voices: relay.decodeOk, pictures: video?.receiver.framesDecoded ?? 0, faults: relay.decodeFail } : { came: 0 };
		});
		for (const [caller, called] of [[ann, old], [old, ann]]) {
			await step(`an app from before the lock, which ${called === old ? 'is called' : 'calls'}, and a server that says nothing of it: until that is clear it hears and shows nothing, then both hear and see each other`, async () => {
				let clear = false;
				onTheWay((event, data) => (event === MEDIA && !clear ? null : CARDS.includes(event) ? withoutCard(data) : undefined), ann);
				old.console.length = 0;
				await calls(caller, called);
				await until('enough has come there under lock', async () => { const { came } = await made(); return came > ENOUGH || came; });
				assert.equal((await lockOf(ann)).state, 'asking');
				const { came, ...rest } = await made();
				assert.deepEqual(rest, { voices: 0, pictures: 0, faults: 0 }, `of ${came} pieces under lock`);
				assert.deepEqual(old.console.filter((line) => /^(pageerror|error)/.test(line) && !line.includes('Failed to load resource')), []);
				clear = true;
				await shows(ann, { state: 'open', why: 'older-app' }, /Wabi is older/, 'that app has said something');
				await hear('in the open', ann, old);
				await old.sees(ann, { camera: 'moving' }, 'in the open'); await ann.sees(old, { camera: 'moving' }, 'in the open');
				const then = await made();
				assert.ok(then.voices && then.pictures, `it counts what it plays: ${JSON.stringify(then)}`);
				await over(ann, old);
			});
		}
		await step('an app from before the lock, where calls were locked before: it stays in the call as long as the person here is asked', async () => {
			await ann.page.evaluate(async (user) => {
				const { keyOfAccount } = await import('/src/lib/authSession.ts');
				localStorage.setItem(keyOfAccount('wabi.calls.locked'), JSON.stringify([user]));
			}, old.stable);
			await calls(ann, old);
			await shows(ann, { state: 'ask', why: 'older-app' }, /Talk anyway/, 'no lock on the other side');
			await ann.page.waitForTimeout(80_000); // it hangs up after a minute in which nothing comes
			assert.equal((await old.state()).inCall, true, 'the older app has hung up');
			onlyHere(ann);
			await press(ann, 'Talk anyway');
			await hear('after she said so', ann, old);
			await over(ann, old);
		});
	}
} finally { await lab.stop(); }
end();
