/**
 * callKeys.ts: how the devices in a call come to each other's keys. Every device has a key of its own for what it sends, and hands it
 * to the others. These words go through the server in the open, and they may: nobody can open anything with them.
 *
 *   hello  this device as the chats know it, the public half of a key pair made for this one call, and a signature over both
 *   keys   the key for what this device sends, sealed for each of the others (hpke.ts), and one signature over all of them
 *   ask    something came that I have no key for
 *   none   this device can keep no key, so a call with it cannot be locked
 *
 * A signature always begins with what it is for, here and once more where the device signs (e2ee.ts), so none can pass for another.
 * The sealed key is tied to this call, to both devices, and to the pair that was made for it: in the next call it opens nowhere.
 */

import { fromBase64, toBase64, utf8, type Bytes } from './bytes';
import { openFor, sealFor } from './hpke';

/** A device as the chats know it: its id, and the public halves of its two keys. */
export interface Device { readonly id: string; readonly enc: string; readonly sign: string }
export interface Hello { v: 1; device: string; enc: string; sign: string; call: string; sig: string }
export interface Keys { kid: number; for: [device: string, enc: string, ct: string][]; sig: string }
export interface KeyWords { hello?: Hello; keys?: Keys; ask?: 1; none?: 1 }

/** What the chats can do for a call. Made for one account: it stops working when somebody else signs in. */
export interface CallIdentity {
	readonly device: Device;
	sign(text: string): Promise<string>;
	verify(sign: string, text: string, signature: string): Promise<boolean>;
	/** Whether this device has seen that one before. `changed`: it has, with other keys. */
	knows(user: string, device: Device): 'yes' | 'no' | 'changed';
	/** The person lets new devices of others in by themselves ("Update encryption keys automatically"). */
	takesNew(): boolean;
	/** From now on it is known. */
	keep(user: string, device: Device): Promise<void>;
}

const POINT = 88; // 65 bytes in base64: a public key. And 64 bytes: a signature.
const DEVICES = 64;
const isText = (value: unknown, least: number, most = least): value is string => typeof value === 'string' && value.length >= least && value.length <= most;
const asRecord = (value: unknown): Record<string, unknown> => (value && typeof value === 'object' ? value as Record<string, unknown> : {});

function readHello(raw: unknown): Hello | undefined {
	const { v, device, enc, sign, call, sig } = asRecord(raw);
	return v === 1 && isText(device, 1, 128) && isText(enc, POINT) && isText(sign, POINT) && isText(call, POINT) && isText(sig, POINT)
		? { v, device, enc, sign, call, sig } : undefined;
}

function readKeys(raw: unknown): Keys | undefined {
	const { kid, for: list, sig } = asRecord(raw);
	return Number.isSafeInteger(kid) && (kid as number) >= 0 && isText(sig, POINT) && Array.isArray(list) && list.length <= DEVICES &&
		list.every((one) => Array.isArray(one) && one.length === 3 && isText(one[0], 1, 128) && isText(one[1], POINT) && isText(one[2], 1, 256))
		? { kid: kid as number, for: list as Keys['for'], sig } : undefined;
}

/** These words come from somebody else's app: what does not look right is left out. */
export function readWords(raw: unknown): KeyWords {
	const { hello, keys, ask, none } = asRecord(raw), words: KeyWords = {}, one = readHello(hello), two = readKeys(keys);
	if (one) words.hello = one;
	if (two) words.keys = two;
	if (ask) words.ask = 1;
	if (none) words.none = 1;
	return words;
}

export const deviceOf = ({ device, enc, sign }: Hello): Device => ({ id: device, enc, sign });

/** `user`: whose device it says it is. The server writes that on every message, and the one who checks takes it from there. */
const helloText = (session: string, user: string, { device, enc, sign, call }: Omit<Hello, 'sig'>): string =>
	JSON.stringify(['wabi-call-hello-v1', session, user, device, enc, sign, call]);

export async function makeHello(session: string, user: string, identity: CallIdentity, call: string): Promise<Hello> {
	const { id: device, enc, sign } = identity.device, hello = { v: 1 as const, device, enc, sign, call };
	return { ...hello, sig: await identity.sign(helloText(session, user, hello)) };
}

export const helloFits = (session: string, user: string, hello: Hello, identity: CallIdentity): Promise<boolean> =>
	identity.verify(hello.sign, helloText(session, user, hello), hello.sig);

/** One end of a handing over. */
export interface End { readonly user: string; readonly hello: Hello }
const tie = (session: string, from: End, to: End, kid: number): Bytes => utf8(JSON.stringify(
	['wabi-call-key-v1', session, from.user, from.hello.device, from.hello.call, to.user, to.hello.device, to.hello.call, kid]));
const keysText = (session: string, { user, hello }: End, kid: number, list: Keys['for']): string =>
	JSON.stringify(['wabi-call-keys-v1', session, user, hello.device, hello.call, kid, list]);

export async function handOver(session: string, from: End, to: readonly End[], kid: number, secret: Bytes, identity: CallIdentity): Promise<Keys> {
	const list = await Promise.all(to.map(async (one): Promise<Keys['for'][number]> => {
		const { enc, ct } = await sealFor(fromBase64(one.hello.call)!, tie(session, from, one, kid), secret);
		return [one.hello.device, toBase64(enc), toBase64(ct)];
	}));
	return { kid, for: list, sig: await identity.sign(keysText(session, from, kid, list)) };
}

/** null: there is none for this device in it, or it is not from there, or something was changed. */
export async function takeOver(session: string, from: End, me: End, mine: CryptoKeyPair, { kid, for: list, sig }: Keys, identity: CallIdentity): Promise<Bytes | null> {
	const sealed = list.find(([device]) => device === me.hello.device), enc = sealed && fromBase64(sealed[1]), ct = sealed && fromBase64(sealed[2]);
	if (!enc || !ct || !await identity.verify(from.hello.sign, keysText(session, from, kid, list), sig)) return null;
	const secret = await openFor(mine, tie(session, from, me, kid), enc, ct);
	return secret?.length === 32 ? secret : null;
}

/** A call that goes from device to device is locked by the connection itself. What ties that to the two people is who signed for its
 *  fingerprint, which stands in this text. `to`: the pair in the hello of the one it is for, so it counts in no other call; nobody,
 *  as long as that one has not said hello. `what`: the message it is in, so an answer cannot pass for an offer. `records`: this
 *  device records the call. */
export const descriptionText = (session: string, { user, hello }: End, to: string | undefined, what: string, description: object, records: boolean): string =>
	JSON.stringify(['wabi-call-sdp-v1', session, user, hello.device, hello.call, to ?? '', what, records, inOrder(description)]);

/** The server may write the words of an object in another order than they came. */
function inOrder(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(inOrder);
	if (!value || typeof value !== 'object') return value;
	return Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)).map(([word, one]) => [word, inOrder(one)]);
}

