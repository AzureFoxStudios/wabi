/**
 * A browser writes a .webm without its length, because it can't know it yet: players then show no time
 * and can't jump. So the first piece gets eleven empty bytes in its Info part, and when the recording is
 * over the length is written into them. Nothing else in the file moves. Firefox leaves a length of zero
 * there, in eleven bytes too; then those are the ones.
 */
const EBML = 0x1a45dfa3, SEGMENT = 0x18538067, INFO = 0x1549a966, SCALE = 0x2ad7b1, DURATION = 0x4489, SEEK = 0x114d9b74;
const EMPTY = [0xec, 0x89, 0, 0, 0, 0, 0, 0, 0, 0, 0], ZERO = [0x44, 0x89, 0x88, 0, 0, 0, 0, 0, 0, 0, 0];
const has = (bytes: Uint8Array, at: number, field: number[]) => field.every((byte, n) => bytes[at + n] === byte);

export interface LengthSpot { at: number; bytes(ms: number): Uint8Array<ArrayBuffer> }

const lengthField = (scale: number) => (ms: number) => {
	const field = new Uint8Array(EMPTY.length);
	field.set([0x44, 0x89, 0x88]);
	new DataView(field.buffer).setFloat64(3, (ms * 1_000_000) / scale);
	return field;
};

function element(bytes: Uint8Array, at: number): { id: number; size: number | null; body: number } | null {
	const idLength = bytes[at] ? Math.clz32(bytes[at]) - 23 : 9, sizeAt = at + idLength, sizeLength = bytes[sizeAt] ? Math.clz32(bytes[sizeAt]) - 23 : 9;
	if (idLength > 4 || sizeLength > 8 || sizeAt + sizeLength > bytes.length) return null;
	const number = (from: number, length: number, first: number) => { let value = first; for (let i = 1; i < length; i++) value = value * 256 + bytes[from + i]; return value; };
	const first = bytes[sizeAt] & (0xff >> sizeLength), size = number(sizeAt, sizeLength, first);
	const unknown = first === 0xff >> sizeLength && bytes.subarray(sizeAt + 1, sizeAt + sizeLength).every((byte) => byte === 0xff);
	return { id: number(at, idLength, bytes[at]), size: unknown ? null : size, body: sizeAt + sizeLength };
}

/** The first piece with room for the length, and where that is. Null when it is no such file, or it has a length. */
export function roomForLength(first: Uint8Array<ArrayBuffer>): { first: Uint8Array<ArrayBuffer>; spot: LengthSpot } | null {
	const head = element(first, 0);
	if (head?.id !== EBML || head.size === null) return null;
	const segment = element(first, head.body + head.size);
	// Only a file that is still being written: in any other, sizes and places further up would have to change too.
	if (segment?.id !== SEGMENT || segment.size !== null) return null;
	let places = false;
	for (let at = segment.body, part; (part = element(first, at)); at = part.body + (part.size ?? 0)) {
		if (part.size === null || part.body + part.size > first.length) return null;
		if (part.id === SEEK && part.size) places = true;
		if (part.id !== INFO) continue;
		const end = part.body + part.size;
		let scale = 1_000_000, zero = -1;
		for (let inside = part.body, field; inside < end && (field = element(first, inside)); inside = field.body + (field.size ?? 0)) {
			if (field.size === null) return null;
			if (field.id === DURATION && has(first, inside, ZERO)) zero = inside;
			else if (field.id === DURATION) return null;
			if (field.id === SCALE) scale = first.subarray(field.body, field.body + field.size).reduce((value, byte) => value * 256 + byte, 0) || scale;
		}
		if (zero >= 0) return { first, spot: { at: zero, bytes: lengthField(scale) } };
		if (places) return null;
		const size = new Uint8Array(8);
		new DataView(size.buffer).setBigUint64(0, BigInt(part.size + EMPTY.length));
		size[0] = 0x01;
		const before = first.subarray(0, at + 4), body = first.subarray(part.body, end), after = first.subarray(end);
		const whole = new Uint8Array(before.length + size.length + body.length + EMPTY.length + after.length);
		let to = 0;
		for (const bytes of [before, size, body, EMPTY, after]) { whole.set(bytes, to); to += bytes.length; }
		return {
			first: whole,
			spot: {
				at: before.length + size.length + body.length,
				bytes: lengthField(scale)
			}
		};
	}
	return null;
}

/** The empty bytes of a file that was cut off, found again. */
export async function lengthSpotIn(file: Blob): Promise<LengthSpot | null> {
	const bytes = new Uint8Array(await file.slice(0, 4096).arrayBuffer());
	const at = bytes.findIndex((_, i) => has(bytes, i, EMPTY) || has(bytes, i, ZERO));
	if (at < 0) return null;
	const without = new Uint8Array([...bytes.subarray(0, at), ...bytes.subarray(at + EMPTY.length)]);
	const scaleAt = without.findIndex((_, i) => without[i] === 0x2a && without[i + 1] === 0xd7 && without[i + 2] === 0xb1);
	const field = scaleAt < 0 ? null : element(without, scaleAt);
	const scale = field?.size ? without.subarray(field.body, field.body + field.size).reduce((value, byte) => value * 256 + byte, 0) : 1_000_000;
	return { at, bytes: lengthField(scale) };
}

export const withLength = (file: Blob, spot: LengthSpot, ms: number): Blob =>
	new Blob([file.slice(0, spot.at), spot.bytes(ms), file.slice(spot.at + EMPTY.length)], { type: file.type });
