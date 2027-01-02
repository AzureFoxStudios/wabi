/**
 * oggPages.ts: a voice goes out as a row of Ogg pages, its head, its tags and then sound. Whoever plays it makes a decoder
 * from the head, and the one used here (opus-recorder) goes by the number of a page alone: 0 and 1 are the header, all
 * others are sound.
 *
 * The encoder sits on the browser's sound thread. It is asked for the head by a message, and in the same moment the microphone
 * is plugged in. In Safari's engine (an iPhone, the Linux app) the sound is often there first. Its head then comes as page 3,
 * say, and whoever takes that for sound hears nothing of this voice.
 */

const TIME = 6, NUMBER = 18, CHECKSUM = 22, SIZES = 26;

const text = (bytes: Uint8Array, at: number, length: number): string => String.fromCharCode(...bytes.subarray(at, at + length));

/** What is in a page. Null: it is none of Ogg. */
function kindOf(page: Uint8Array): 'head' | 'tags' | 'sound' | null {
	if (page.length <= SIZES || text(page, 0, 4) !== 'OggS') return null;
	const word = text(page, SIZES + 1 + page[SIZES], 8);
	return word === 'OpusHead' ? 'head' : word === 'OpusTags' ? 'tags' : 'sound';
}

const wordsOf = (page: Uint8Array): DataView => new DataView(page.buffer, page.byteOffset, page.length);

/** Players of files look at the checksum, and the number is a part of what it counts. */
function giveNumber(page: Uint8Array, number: number): void {
	const words = wordsOf(page);
	if (words.getUint32(NUMBER, true) === number) return;
	words.setUint32(NUMBER, number, true);
	if (number < 2) page.fill(0, TIME, TIME + 8); // the header is before all sound
	words.setUint32(CHECKSUM, 0);
	let sum = 0;
	for (const byte of page) {
		sum ^= byte << 24;
		for (let bit = 0; bit < 8; bit++) sum = sum < 0 ? sum << 1 ^ 0x04c11db7 : sum << 1;
	}
	words.setUint32(CHECKSUM, sum, true);
}

/** Hands on the pages of one encoder so that they can be played: the head and the tags first, each page with its place in
 *  the row as its number. Of the sound that comes before them the last `early` pages are kept and go out right behind them. */
export function headerFirst(send: (page: Uint8Array) => void, early = Infinity): (page: Uint8Array) => void {
	const waits: Uint8Array[] = [];
	let sent = 0;
	const next = (page: Uint8Array) => { giveNumber(page, sent++); send(page); };
	return page => {
		const kind = kindOf(page);
		if (!kind) return send(page);
		if (kind === 'sound' && sent < 2) {
			waits.push(page);
			if (waits.length > early) waits.shift();
			return;
		}
		next(page);
		if (sent === 2) for (const one of waits.splice(0)) next(one);
	};
}

/** For the decoder: each page in a piece gets a number that says what it is, whatever an older app has written there. The
 *  checksum stays as it was, because the decoder doesn't look at it and nobody else gets these pages. */
export function numberByKind(piece: Uint8Array): void {
	for (let at = 0; at < piece.length;) { // a thin voice sends two in one now and then
		const page = piece.subarray(at), kind = kindOf(page);
		if (!kind) return;
		const words = wordsOf(page), number = words.getUint32(NUMBER, true);
		words.setUint32(NUMBER, kind === 'head' ? 0 : kind === 'tags' ? 1 : Math.max(number, 2), true);
		const sound = SIZES + 1 + page[SIZES];
		at += page.subarray(SIZES + 1, sound).reduce((sum, size) => sum + size, sound);
	}
}

/** Goes behind the decoder's own script: a page that is no sound is silent, and the decoder goes on with the next one. libopus
 *  answers such a page with a number below zero, and what comes behind it there does not expect that. */
export const DECODER_GOES_ON = 'Object.defineProperty(Module,"_opus_decode_float",{writable:false,value:function(reads){' +
	'return function(){return Math.max(0,reads.apply(null,arguments))}}(Module._opus_decode_float)});';

/** The head that every voice here has: one channel, 48 kHz. For a voice that comes without, because somebody was not there
 *  when it began and the server has not kept it. */
export const A_HEAD = Uint8Array.from(`OggS\0\x02${'\0'.repeat(20)}\x01\x13OpusHead\x01\x01\0\x0f\x80\xbb\0\0\0\0\0`, sign => sign.charCodeAt(0));
