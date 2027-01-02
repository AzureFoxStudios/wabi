// What the checks of calls that are locked from device to device have in common: a line between an app and the server that can be
// listened to and changed, and what a call says about its lock. See call-lock-, group-lock- and room-lock-browser-smoke.mjs.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { until } from './call-lab.mjs';

const pictures = process.env.WABI_SMOKE_SCREENSHOTS;
const DESKTOP = { width: 1280, height: 800 }, PHONE = { width: 390, height: 844 };
export const MEDIA = 'wabidb-media';

/** Everything between this person's app and the server. `line.said`: what has gone over it. `line.out` and `line.back` may hand on
 *  something else than what came, or null: then it gets lost. */
export async function listensIn(one) {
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

/** The same, for a call of more than two. All made-up microphones tick alike: what comes straight from the others the browser takes for
 *  an echo, and mutes the own one. */
export async function arrives(one) {
	await listensIn(one);
	await one.page.evaluate(async () => (await import('/src/lib/mediaRuntime.ts')).setAudioProcessingMode('studio'));
}

/** What this person's app has sent of its calls. What comes back may be older: the server keeps how a sound began. */
export const pieces = ({ wire }) => wire.said.filter(({ way, event }) => way === 'out' && event === MEDIA).map(({ data }) => data);
/** A full VP8 picture has these three bytes after the first three: whoever can read a picture finds them there (RFC 6386, 9.1). */
export const readable = (piece) => Boolean(piece.payload) && Buffer.from(piece.payload, 'base64').subarray(3, 6).equals(Buffer.from([0x9d, 0x01, 0x2a]));
const sealed = (one) => pieces(one).filter(({ lock, payload }) => lock === 1 && payload).length;
/** With fewer under lock on the line it says little that nothing could be read there. */
const ENOUGH = 20;
export const enough = (...people) => Promise.all(people.map((one) => until(`${one.name}: enough has gone over the line`, () => sealed(one) > ENOUGH || sealed(one))));
export function nothingReadable(...people) {
	for (const one of people) {
		const all = pieces(one), open = all.filter((piece) => !piece.lock && piece.here !== 'gone');
		assert.ok(sealed(one) > ENOUGH, `${one.name}: only ${sealed(one)} of ${all.length} pieces went over the line under lock`);
		assert.deepEqual(open.slice(0, 3), [], `${one.name}: ${open.length} of ${all.length} pieces went over the line in the open`);
		assert.equal(all.filter(readable).length, 0, `${one.name}: a picture could be read on the line`);
	}
}

/** The number of the key that a piece is locked with (RFC 9605, 4.3). Sixteen steps of one key make a generation. */
export const keyOf = ({ payload }) => {
	const bytes = Buffer.from(payload, 'base64'), short = (bytes[0] >> 4) & 7;
	return bytes[0] & 0x80 ? bytes.readUIntBE(1, short + 1) : short;
};
export const newest = (one) => keyOf(pieces(one).findLast(({ lock, payload }) => lock === 1 && payload));
export const generation = (one) => newest(one) >> 4;
export const from = (data, one) => String(data.userId ?? data.senderId).replace(/^user-/, '') === String(one.account.id);

/** What the call says about its lock: on the inside, and on the screen. */
export const lockOf = (one) => one.page.evaluate(async () => {
	let views;
	(await import('/src/lib/callingStateStores.ts')).callLockViews.subscribe((all) => { views = all; })();
	return Object.values(views)[0] ?? null;
});
export const shows = (one, wanted, words, why, timeout) => until(`${one.name}: the call is ${JSON.stringify(wanted)}, ${why}`, async () => {
	const now = await lockOf(one);
	if (now?.state !== wanted.state || (wanted.why && now.why !== wanted.why)) return now;
	await one.press('openChannelCallPanel');
	const said = await one.page.locator('.call-lock-line').innerText();
	return words.test(said) || said;
}, timeout);
export const LOCKED = /Experimental encryption/, OPEN = /Server-readable/;
export const locked = (why, ...people) => Promise.all(people.map((one) => shows(one, { state: 'locked' }, LOCKED, why)));
export const route = (mode, ...people) => Promise.all(people.map(({ page }) => page.evaluate(async (mode) => (await import('/src/lib/mediaRuntime.ts')).setCallTransportMode(mode), mode)));
export const press = (one, label) => one.page.locator('.call-lock-line').getByRole('button', { name: label }).click();
/** From now on the line of these people gives on what this makes of it. */
export const onTheWay = (change, ...people) => { for (const { wire } of people) wire.back = change; };

/** What the server makes of a piece of this person's when it changes one bit of it. */
export const oneBitChanged = (one) => (event, data) => {
	if (event !== MEDIA || data.lock !== 1 || !data.payload || !from(data, one)) return undefined;
	const bytes = Buffer.from(data.payload, 'base64');
	bytes[bytes.length >> 1] ^= 1;
	return { ...data, payload: bytes.toString('base64') };
};

/** What another device than the one it says it is would say of itself in this call: its number, and keys made just now. */
export const madeUp = (one, session) => one.page.evaluate(async ({ me, session }) => {
	const from = (path) => import(/* @vite-ignore */ `/src/lib/${path}.ts`);
	const [{ makeHello }, { callDevice }, { newKeyPair, publicBytes }, { toBase64, utf8 }] =
		await Promise.all(['callLock/callKeys', 'e2ee', 'callLock/hpke', 'callLock/bytes'].map(from));
	const how = { name: 'ECDSA', namedCurve: 'P-256', hash: 'SHA-256' }, pair = await crypto.subtle.generateKey(how, true, ['sign', 'verify']);
	const device = { ...(await callDevice()).device, sign: toBase64(await publicBytes(pair.publicKey)) };
	const sign = async (text) => toBase64(new Uint8Array(await crypto.subtle.sign(how, pair.privateKey, utf8(`wabi-call-v1|${text}`))));
	return makeHello(session, me, { device, sign }, toBase64(await publicBytes((await newKeyPair()).publicKey)));
}, { me: one.stable, session });

/** With WABI_SMOKE_SCREENSHOTS: what this person has on the screen now, on a computer and on a phone, dark and light. */
export async function picture(one, name) {
	if (!pictures) return;
	for (const [size, viewport] of [['desktop', DESKTOP], ['phone', PHONE]]) for (const theme of ['wabi-ink', 'light']) {
		await one.page.setViewportSize(viewport);
		await one.page.evaluate(async (theme) => (await import('/src/lib/theme/themeStore.ts')).themeStore.setThemeId(theme), theme);
		await one.page.waitForTimeout(700);
		await one.page.screenshot({ path: join(pictures, `${name}-${size}-${theme}.png`) });
	}
	await one.page.setViewportSize(DESKTOP);
}
