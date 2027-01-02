/** bytes.ts: the few moves with bytes that the lock of a call needs again and again. */

export type Bytes = Uint8Array<ArrayBuffer>;

export function joined(...parts: readonly Uint8Array[]): Bytes {
	const all = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
	let at = 0;
	for (const part of parts) {
		all.set(part, at);
		at += part.length;
	}
	return all;
}

/** A whole number in so many bytes, the biggest part first. */
export function bigEndian(value: number, length: number): Bytes {
	const bytes = new Uint8Array(length);
	for (let at = length - 1; at >= 0; at--) {
		bytes[at] = value % 256;
		value = Math.floor(value / 256);
	}
	return bytes;
}

const encoder = new TextEncoder();
export const utf8 = (text: string): Bytes => encoder.encode(text) as Bytes;

export function toBase64(bytes: Uint8Array): string {
	let binary = '';
	// All at once is too much for one call when it is a big picture.
	for (let at = 0; at < bytes.length; at += 0x8000) binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
	return btoa(binary);
}

/** null: this is none. It comes from somebody else's app. */
export function fromBase64(text: string): Bytes | null {
	let binary: string;
	try { binary = atob(text); } catch { return null; }
	const bytes = new Uint8Array(binary.length);
	for (let at = 0; at < binary.length; at++) bytes[at] = binary.charCodeAt(at);
	return bytes;
}
