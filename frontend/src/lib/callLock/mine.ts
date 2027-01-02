/**
 * mine.ts: what this device brings into a call, of two or of many: who it is, a key pair that was made for this one call, and the key
 * for what it sends.
 */

import { toBase64, type Bytes } from './bytes';
import { makeHello, type CallIdentity, type End } from './callKeys';
import type { SendingKey } from './callPieces';
import { newKeyPair, publicBytes } from './hpke';
import { frameKey, nextBaseKey } from './sframe';

export interface Mine { readonly identity: CallIdentity; readonly pair: CryptoKeyPair; readonly end: End }

/** null: this device can keep no key. */
export async function bring(session: string, me: string, identity: CallIdentity | null): Promise<Mine | null> {
	if (!identity) return null;
	const pair = await newKeyPair();
	return { identity, pair, end: { user: me, hello: await makeHello(session, me, identity, toBase64(await publicBytes(pair.publicKey))) } };
}

/** The number of a key says which key it is, and how many steps it has taken (RFC 9605, 5.1). */
export const STEPS = 16;
export const generationOf = (kid: number): number => Math.floor(kid / STEPS);

export type OwnKey = SendingKey & { readonly secret: Bytes };
const own = async (secret: Bytes, kid: number): Promise<OwnKey> => ({ secret, key: await frameKey(secret, kid, 'encrypt'), next: 0 });

export const ownKey = (generation: number): Promise<OwnKey> => own(crypto.getRandomValues(new Uint8Array(32)), generation * STEPS);

/** One step on. null: this key has taken all it can, and a new one has to take its place. */
export const stepped = async ({ secret, key: { kid } }: OwnKey): Promise<OwnKey | null> =>
	(kid + 1) % STEPS ? own(await nextBaseKey(secret), kid + 1) : null;
