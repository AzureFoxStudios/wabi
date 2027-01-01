/**
 * Finds where a photo or film was taken, inside the file itself, and writes over it.
 *
 * Everything stays as long as it was. No offset in the file moves and nothing is saved anew, so the
 * picture is the same, bit by bit. Of a film only the description is read (`moov`, wherever it
 * stands), never the film: the result is the old file with a few pieces swapped.
 *
 * Gone: the place in every form these formats have for it, the serial numbers of camera and lens,
 * the owner's name in the camera, and the maker's private notes. Kept: maker, model, title,
 * description, author, copyright, dates, rotation, colours.
 *
 * What it doesn't know, it leaves alone. Not read at all: Matroska/WebM, AVI, AVCHD (.mts), CR3, PDF,
 * and what a dashcam hides between the pieces of its film. A signed picture without a place stays as it is.
 */

/** Text with a place in it is short. A larger block is something else, such as a depth map. */
const MOST_TEXT = 32 * 1024 * 1024;
const WINDOW = 256 * 1024;
const SPACE = 0x20;

const latin = new TextDecoder('latin1');
const u16 = (bytes: Uint8Array, at: number) => (bytes[at] << 8) | bytes[at + 1];
const u32 = (bytes: Uint8Array, at: number) => ((bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3]) >>> 0;
const u64 = (bytes: Uint8Array, at: number) => u32(bytes, at) * 2 ** 32 + u32(bytes, at + 4);
const put32 = (bytes: Uint8Array, at: number, value: number) => new DataView(bytes.buffer, bytes.byteOffset).setUint32(at, value);
const word = (bytes: Uint8Array, at: number, length = 4) => latin.decode(bytes.subarray(at, at + length));

/** `bytes` null: zeros. */
type Patch = { at: number; length: number; bytes: Uint8Array | null };

class Book {
	patches: Patch[] = [];
	/** There was a place in it. */
	place = false;
	/** There is one in it that cannot be taken out here. */
	left = false;
	/** It carries content credentials, which hold only as long as nobody changes the file. */
	signed = false;
	/** So many bytes that belong to nothing are skipped while looking for the blocks of a JPEG, in the whole file. */
	strays = 1024 * 1024;
	private window = new Uint8Array(0);
	private from = 0;
	constructor(readonly file: Blob) {}

	async read(at: number, length: number): Promise<Uint8Array> {
		if (at < 0 || length < 0 || at + length > this.file.size) throw new RangeError('Past the end of the file');
		if (at < this.from || at + length > this.from + this.window.length) {
			const bytes = new Uint8Array(await this.file.slice(at, at + Math.max(length, WINDOW)).arrayBuffer());
			if (bytes.length < length) throw new RangeError('The file gave less than it has');
			if (length > WINDOW) return bytes;
			this.window = bytes;
			this.from = at;
		}
		return this.window.slice(at - this.from, at - this.from + length);
	}

	/** The file with its patches. Untouched pieces stay on the disk. */
	result(): Blob {
		const parts: BlobPart[] = [];
		const zeros = new Uint8Array(64 * 1024);
		const nothing = (length: number) => { for (let left = length; left > 0; left -= zeros.length) parts.push(left < zeros.length ? zeros.subarray(0, left) : zeros); };
		const order = this.patches.map((patch, turn) => ({ ...patch, turn })).sort((a, b) => a.at - b.at || a.turn - b.turn);
		let done = 0;
		for (let index = 0; index < order.length; ) {
			const { at } = order[index];
			let end = at, next = index;
			while (next < order.length && (next === index || order[next].at < end)) { end = Math.max(end, order[next].at + order[next].length); next += 1; }
			if (at > done) parts.push(this.file.slice(done, at));
			const group = order.slice(index, next).sort((a, b) => a.turn - b.turn);
			if (group.every((patch) => !patch.bytes)) nothing(end - at);
			else {
				const whole = new Uint8Array(end - at);
				for (const patch of group) whole.subarray(patch.at - at, patch.at - at + patch.length).set(patch.bytes ?? new Uint8Array(patch.length));
				parts.push(whole);
			}
			done = end;
			index = next;
		}
		if (done < this.file.size) parts.push(this.file.slice(done));
		return new Blob(parts, { type: this.file.type });
	}
}

/** Some pieces of the file, read and written as if they were one. */
class View {
	readonly size: number;
	constructor(readonly book: Book, private parts: { at: number; length: number }[]) {
		this.size = parts.reduce((sum, part) => sum + part.length, 0);
	}
	private pieces(at: number, length: number): { at: number; length: number }[] {
		if (at < 0 || length < 0 || at + length > this.size) throw new RangeError('Past the end of a block');
		const found: { at: number; length: number }[] = [];
		for (const part of this.parts) {
			if (length > 0 && at < part.length) {
				const some = Math.min(length, part.length - at);
				found.push({ at: part.at + at, length: some });
				length -= some;
				at = 0;
			} else at -= part.length;
			if (at < 0) at = 0;
		}
		return found;
	}
	slice(at: number, length = this.size - at): View {
		return new View(this.book, this.pieces(at, length));
	}
	async read(at: number, length: number): Promise<Uint8Array> {
		const pieces = this.pieces(at, length);
		if (pieces.length === 1) return this.book.read(pieces[0].at, length);
		const whole = new Uint8Array(length);
		let to = 0;
		for (const piece of pieces) { whole.set(await this.book.read(piece.at, piece.length), to); to += piece.length; }
		return whole;
	}
	write(at: number, bytes: Uint8Array): void {
		let from = 0;
		for (const piece of this.pieces(at, bytes.length)) {
			this.book.patches.push({ ...piece, bytes: bytes.slice(from, from + piece.length) });
			from += piece.length;
		}
	}
	clear(at: number, length: number): void {
		for (const piece of this.pieces(at, length)) this.book.patches.push({ ...piece, bytes: null });
	}
}

/** One damaged block says nothing about the next one. */
async function each(look: () => Promise<void>): Promise<void> {
	try { await look(); } catch (error) { if (!(error instanceof RangeError)) throw error; }
}

// ---------------------------------------------------------------- Text: XMP, the XML of Sony, JSON in content credentials

const PLACE = String.raw`(?:[\w.-]+:(?:G(?:PS|ps)\w*|Location(?:Created|Shown|Name|Id)?|Sublocation|City|ProvinceState|Country(?:Code|Name)?|WorldRegion|Latitude|Longitude|coverage)|photoshop:State)`;
const OWNER = String.raw`[\w.-]+:(?:\w*SerialNumber|OwnerName|CameraOwnerName|HostComputer)`;
// No look-behind here: Safari before 16.4 would not load the app any more.
const written = (name: string) => new RegExp(String.raw`\s${name}\s*=\s*(?:"[^"]*"|'[^']*')`, 'g');
const opened = (name: string) => new RegExp(String.raw`<(${name})(?=[\s/>])[^<>]*>`, 'g');
const PLACES = [written(PLACE), opened(PLACE), /<(Group)\s+name="ExifGPS"[^<>]*>/g, /<(Item)\s+name="(?:GPS|Latitude|Longitude)\w*"[^<>]*>/g];
const OWNERS = [written(OWNER), opened(OWNER), /\sserialNo\s*=\s*"[^"]*"/g];

/** Every match, a tag together with what is in it. The end is looked up by hand: a pattern for it could take minutes on a text made to be nasty. */
function* matches(words: string, kind: RegExp): Generator<[from: number, length: number]> {
	const never = new Set<string>();
	let done = 0;
	for (const match of words.matchAll(kind)) {
		const [all, tag] = match, from = match.index;
		if (from < done) continue;
		let end = from + all.length;
		if (tag && !all.endsWith('/>')) {
			const close = `</${tag}`;
			// Nobody forgets a hundred different ends. Such a text only wants to keep us busy.
			let at = never.has(tag) || never.size > 100 ? -1 : words.indexOf(close, end);
			while (at >= 0 && !/[\s>]/.test(words[at + close.length] ?? '>')) at = words.indexOf(close, at + 1);
			if (at < 0) { never.add(tag); continue; }
			end = words.indexOf('>', at) + 1;
			if (!end) return;
		}
		done = end;
		yield [from, end - from];
	}
}
const IN_JSON = /("(?:[\w.-]+:)?(?:GPS\w*|Latitude|Longitude|LocationCreated|City|Country|Sublocation)"\s*:\s*)("(?:[^"\\]|\\.)*"|-?\d[\d.]*)/gi;

async function text(view: View): Promise<void> {
	if (view.size > MOST_TEXT || view.size === 0) return;
	const bytes = await view.read(0, view.size);
	// UTF-16 has a zero in every letter. They stay where they are.
	const spots = bytes.includes(0) ? Array.from(bytes.keys()).filter((at) => bytes[at] !== 0) : null;
	const words = latin.decode(spots ? Uint8Array.from(spots, (at) => bytes[at]) : bytes);
	let changed = false;
	const wipe = (from: number, length: number) => {
		for (let at = from; at < from + length; at += 1) bytes[spots ? spots[at] : at] = SPACE;
		changed = true;
	};
	for (const kind of PLACES) for (const [from, length] of matches(words, kind)) { wipe(from, length); view.book.place = true; }
	for (const kind of OWNERS) for (const [from, length] of matches(words, kind)) wipe(from, length);
	for (const match of words.matchAll(IN_JSON)) {
		const [, name, value] = match, from = match.index + name.length;
		if (!/[^\s"0]/.test(value)) continue;
		if (value[0] === '"') wipe(from + 1, value.length - 2);
		else { wipe(from, value.length); const last = from + value.length - 1; bytes[spots ? spots[last] : last] = 0x30; }
		view.book.place = true;
	}
	if (changed) view.write(0, bytes);
}

// ---------------------------------------------------------------- IPTC and the blocks of Photoshop

/** Content location, city, part of the city, province, country. */
const IPTC_PLACES = [26, 27, 90, 92, 95, 100, 101];

async function iptc(view: View): Promise<void> {
	const bytes = await view.read(0, view.size);
	for (let at = 0; at + 5 <= bytes.length && bytes[at] === 0x1c; ) {
		const length = u16(bytes, at + 3);
		if (length & 0x8000 || at + 5 + length > bytes.length) return;
		if (bytes[at + 1] === 2 && IPTC_PLACES.includes(bytes[at + 2]) && bytes.subarray(at + 5, at + 5 + length).some((byte) => byte !== SPACE)) {
			view.write(at + 5, new Uint8Array(length).fill(SPACE));
			view.book.place = true;
		}
		at += 5 + length;
	}
}

async function photoshop(view: View): Promise<void> {
	for (let at = 0; at + 12 <= view.size; ) {
		const head = await view.read(at, 7);
		if (word(head, 0) !== '8BIM') return;
		const start = at + 6 + ((head[6] + 2) & ~1);
		const size = u32(await view.read(start, 4), 0);
		if (start + 4 + size > view.size) return;
		const block = view.slice(start + 4, size), kind = u16(head, 4);
		await each(() => kind === 0x0404 ? iptc(block) : kind === 0x0422 ? exif(block) : kind === 0x0424 ? text(block) : Promise.resolve());
		at = start + 4 + ((size + 1) & ~1);
	}
}

// ---------------------------------------------------------------- Exif, TIFF and the raw formats built on it

const TYPE_SIZE = [0, 1, 1, 2, 4, 8, 1, 1, 2, 4, 8, 4, 8, 4];
const GPS = 0x8825, MAKER_NOTE = 0x927c;
/** Serial numbers of camera and lens, the owner's name, the computer. */
const OWNER_TAGS = [0xa430, 0xa431, 0xa435, 0xc62f, 0x013c];

/**
 * `whole`: the file itself is this block (TIFF, DNG, NEF, …). Raw converters need the maker's notes
 * there and in the finished JPEG inside it, so those stay (`notes`). Otherwise nothing shows them.
 * Only Apple's are needed for its HDR pictures.
 */
async function exif(view: View, whole = false, notes = whole): Promise<void> {
	if (view.size < 8) return;
	const head = await view.read(0, 8), little = word(head, 0, 2) === 'II';
	if (!little && word(head, 0, 2) !== 'MM') return;
	const n16 = (bytes: Uint8Array, at: number) => little ? bytes[at] | (bytes[at + 1] << 8) : u16(bytes, at);
	const n32 = (bytes: Uint8Array, at: number) => little ? (bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16) | (bytes[at + 3] << 24)) >>> 0 : u32(bytes, at);
	if (![42, 0x55, 0x4f52, 0x5352].includes(n16(head, 2))) return;
	/** The list at this address, with what follows it (4 bytes: where the next one is). */
	const list = async (at: number) => {
		if (at < 8 || at + 2 > view.size) return null;
		const count = n16(await view.read(at, 2), 0);
		if (!count || count > 4096 || at + 2 + count * 12 > view.size) return null;
		const bytes = await view.read(at, Math.min(2 + count * 12 + 4, view.size - at));
		return { count, bytes, entries: Array.from({ length: count }, (_, index) => {
			const spot = 2 + index * 12, size = (TYPE_SIZE[n16(bytes, spot + 2)] ?? 0) * n32(bytes, spot + 4);
			return { spot, tag: n16(bytes, spot), type: n16(bytes, spot + 2), size, where: size <= 4 ? at + spot + 8 : n32(bytes, spot + 8), value: n32(bytes, spot + 8) };
		}) };
	};
	const inside = (entry: { where: number; size: number }) => entry.where + entry.size <= view.size;

	const queue = [n32(head, 4)], seen = new Set<number>();
	for (let at = queue.shift(); at !== undefined; at = queue.shift()) {
		if (seen.has(at)) continue;
		seen.add(at);
		const here = await list(at);
		if (!here) continue;
		const gone = new Set<number>();
		for (const entry of here.entries) {
			const { tag, size, where, value, spot } = entry;
			if (tag === GPS) {
				view.book.place = true;
				gone.add(spot);
				const places = seen.has(value) ? null : await list(value);
				seen.add(value);
				if (!places) continue;
				for (const place of places.entries) if (place.size > 4 && inside(place)) {
					if (place.size > 64 * 1024) view.book.left = true;
					else view.clear(place.where, place.size);
				}
				view.clear(value, places.bytes.length);
			} else if (OWNER_TAGS.includes(tag)) {
				gone.add(spot);
				if (size > 4 && size <= 64 * 1024 && inside(entry)) view.clear(where, size);
			} else if (tag === MAKER_NOTE && !notes && size > 4 && inside(entry)) {
				if (size >= 9 && word(await view.read(where, 9), 0, 9) === 'Apple iOS') continue;
				gone.add(spot);
				view.clear(where, size);
			} else if (whole && (tag === 0x0201 || tag === 0x0111 || tag === 0x002e)) {
				// A raw photo carries a finished JPEG, and that one can have an Exif block of its own.
				const at = tag === 0x002e ? where : value;
				if ((tag !== 0x0111 || size <= 4) && at + 3 <= view.size) await each(async () => {
					const start = await view.read(at, 3);
					if (start[0] === 0xff && start[1] === 0xd8 && start[2] === 0xff) await jpegHead(view.slice(at), true);
				});
			} else if (tag === 0x8769) queue.push(value);
			else if (tag === 0x014a && inside(entry)) {
				const addresses = await view.read(where, Math.min(size, 256) & ~3);
				for (let index = 0; index < addresses.length; index += 4) queue.push(n32(addresses, index));
			} else if ([0x02bc, 0x83bb, 0x8649].includes(tag) && inside(entry)) {
				await each(() => (tag === 0x02bc ? text : tag === 0x83bb ? iptc : photoshop)(view.slice(where, size)));
			}
		}
		const after = 2 + here.count * 12;
		if (here.bytes.length >= after + 4) queue.push(n32(here.bytes, after));
		if (!gone.size) continue;
		// The rest of the list moves up. Values are found by their address, and those stay.
		const shorter = new Uint8Array(here.bytes.length), kept = here.entries.filter((entry) => !gone.has(entry.spot)).map((entry) => here.bytes.subarray(entry.spot, entry.spot + 12));
		// An empty list is a damaged file to some readers (libtiff), so it gets one entry that means "padding": four zeros.
		if (!kept.length) kept.push(Uint8Array.from(little ? [0x1c, 0xea, 7, 0, 4, 0, 0, 0, 0, 0, 0, 0] : [0xea, 0x1c, 0, 7, 0, 0, 0, 4, 0, 0, 0, 0]));
		shorter.set(little ? [kept.length & 255, kept.length >> 8] : [kept.length >> 8, kept.length & 255]);
		kept.forEach((entry, index) => shorter.set(entry, 2 + index * 12));
		shorter.set(here.bytes.subarray(after), 2 + kept.length * 12);
		view.write(at, shorter);
	}
}

// ---------------------------------------------------------------- JPEG

const EXIF_HEAD = 'Exif\0\0', XMP_HEAD = 'http://ns.adobe.com/xap/1.0/\0', XMP_MORE = 'http://ns.adobe.com/xmp/extension/\0', PHOTOSHOP_HEAD = 'Photoshop 3.0\0';

/** The blocks before the picture. Gives from where on nobody has looked yet. `notes`: the maker's notes stay. */
async function jpegHead(view: View, notes = false): Promise<number> {
	const more: View[] = [], adobe: View[] = [], credentials: View[] = [];
	let at = 2, stray: number | undefined;
	while (at + 4 <= view.size) {
		const head = await view.read(at, 4), kind = head[1];
		if (head[0] !== 0xff || kind === 0) {
			// Something between two blocks. Readers go on to the next 0xFF, so a place behind it counts.
			stray ??= at;
			const some = await view.read(at + 1, Math.min(256, view.size - at - 1)), next = some.indexOf(0xff);
			const far = 1 + (next < 0 ? some.length : next);
			if ((view.book.strays -= far) < 0) break;
			at += far;
			continue;
		}
		if (kind === 0xff) { at += 1; continue; }
		// 0xD8: here begins another picture, and `behind` finds that one.
		if (kind === 0xda || kind === 0xd9 || kind === 0xd8) break;
		if (kind === 0x01 || (kind >= 0xd0 && kind <= 0xd7)) { at += 2; continue; }
		const length = u16(head, 2);
		if (length < 2 || at + 2 + length > view.size) break;
		const block = view.slice(at + 4, length - 2);
		if (kind === 0xe1 || kind === 0xe6 || kind === 0xed || kind === 0xeb) {
			const start = word(await block.read(0, Math.min(block.size, 40)), 0, 40);
			const body = (head: string, skip = 0) => block.slice(head.length + skip);
			if (kind === 0xeb) { if (block.size > 8 && start.startsWith('JP')) credentials.push(block.slice(8)); }
			// The settings of a GoPro, with its serial number.
			else if (kind === 0xe6) { if (start.startsWith('GoPro\0')) block.clear(6, block.size - 6); }
			else if (kind === 0xed) { if (start.startsWith(PHOTOSHOP_HEAD)) adobe.push(body(PHOTOSHOP_HEAD)); }
			else if (start.startsWith(EXIF_HEAD)) await each(() => exif(body(EXIF_HEAD), false, notes));
			else if (start.startsWith(XMP_HEAD)) await each(() => text(body(XMP_HEAD)));
			else if (start.startsWith(XMP_MORE) && block.size > XMP_MORE.length + 40) more.push(body(XMP_MORE, 40));
		}
		at += 2 + length;
	}
	// One text can go over several blocks.
	const joined = (views: View[]) => new View(view.book, views.flatMap((some) => some['parts']));
	if (more.length) await each(() => text(joined(more)));
	if (adobe.length) await each(() => photoshop(joined(adobe)));
	if (credentials.length) view.book.signed = true;
	if (credentials.length) await each(() => text(joined(credentials)));
	return stray ?? at;
}

/**
 * Whatever comes after the first picture: more pictures with their own Exif, the film of a moving
 * photo, and Samsung's note about the country of the phone network. Inside a JPEG picture 0xFF is
 * never followed by 0xD8, so a beginning found here is one.
 */
async function behind(view: View, from: number): Promise<void> {
	for (let start = from; start < view.size; start += WINDOW) {
		const bytes = await view.read(start, Math.min(WINDOW + 16, view.size - start)), end = Math.min(WINDOW, bytes.length);
		for (let at = 0; at < end; at += 1) {
			const letter = bytes[at];
			if (letter === 0xff && bytes[at + 1] === 0xd8 && bytes[at + 2] === 0xff) await each(async () => { await jpegHead(view.slice(start + at)); });
			else if (letter === 0x66 && word(bytes, at) === 'ftyp') {
				const film = start + at - 4;
				if (film < 0) continue;
				const size = u32(await view.read(film, 4), 0);
				if (size >= 16 && size <= 512 && size % 4 === 0) await each(() => boxes(view.slice(film)));
			} else if (letter === 0x4d && word(bytes, at, 8) === 'MCC_Data' && /^\d{3}$/.test(word(bytes, at + 8, 3)) && word(bytes, at + 8, 3) !== '000') {
				view.write(start + at + 8, new Uint8Array(3).fill(0x30));
				view.book.place = true;
			}
		}
	}
}

// ---------------------------------------------------------------- PNG

let crcTable: Uint32Array | undefined;
function crc32(bytes: Uint8Array): number {
	crcTable ??= Uint32Array.from({ length: 256 }, (_, value) => { for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1; return value; });
	let crc = ~0;
	for (const byte of bytes) crc = crcTable[(crc ^ byte) & 255] ^ (crc >>> 8);
	return ~crc >>> 0;
}

async function inflate(bytes: Uint8Array): Promise<Uint8Array | null> {
	try {
		const reader = new Blob([bytes as BlobPart]).stream().pipeThrough(new DecompressionStream('deflate')).getReader();
		const parts: Uint8Array[] = [];
		for (let size = 0; ; ) {
			const { done, value } = await reader.read();
			if (done) return new Uint8Array(await new Blob(parts as BlobPart[]).arrayBuffer());
			parts.push(value);
			size += value.length;
			if (size > MOST_TEXT) { void reader.cancel(); return null; }
		}
	} catch { return null; }
}

/** What ImageMagick makes of an Exif, XMP or IPTC block: its name, its length and then hex. */
function fromHex(words: string): Uint8Array {
	const digits = words.replace(/^\s*\S+\s+\d+\s/, '').replace(/[^0-9a-f]/gi, '');
	return Uint8Array.from({ length: digits.length >> 1 }, (_, index) => parseInt(digits.slice(index * 2, index * 2 + 2), 16));
}

async function png(view: View): Promise<void> {
	for (let at = 8; at + 12 <= view.size; ) {
		const head = await view.read(at, 8), size = u32(head, 0), kind = word(head, 4);
		if (at + 12 + size > view.size) return;
		if (['eXIf', 'iTXt', 'tEXt', 'zTXt', 'caBX'].includes(kind) && size <= MOST_TEXT) {
			const data = await view.read(at + 8, size), name = kind === 'eXIf' || kind === 'caBX' ? '' : word(data, 0, Math.max(0, data.indexOf(0)));
			const rest = data.subarray(name.length + 1);
			/** Looks at a block on its own, and gives it back without the place. */
			const cleaned = async (bytes: Uint8Array, look: (block: View) => Promise<void>) => {
				const book = new Book(new Blob([bytes as BlobPart]));
				await each(() => look(new View(book, [{ at: 0, length: bytes.length }])));
				if (book.place) view.book.place = true;
				if (book.left) view.book.left = true;
				return { place: book.place, bytes: book.patches.length ? new Uint8Array(await book.result().arrayBuffer()) : null };
			};
			let better: Uint8Array | null = null, drop = false;
			if (kind === 'eXIf') better = (await cleaned(data, exif)).bytes;
			else if (kind === 'caBX') { view.book.signed = true; better = (await cleaned(data, text)).bytes; }
			else if (/^(?:exif:|xmp:|iptc:)?(?:GPS\w*|Latitude|Longitude|Location|City|Country)$/i.test(name)) drop = view.book.place = true;
			else if (/^exif:(?:MakerNote|\w*SerialNumber|CameraOwnerName|HostComputer)$/i.test(name)) drop = true;
			else {
				const raw = /^Raw profile type (exif|app1|xmp|iptc|8bim)$/i.exec(name)?.[1].toLowerCase();
				const packed = kind === 'zTXt' || (kind === 'iTXt' && rest[0] === 1);
				if (raw || name === 'XML:com.adobe.xmp') {
					// iTXt: packed or not, how, language, name in that language, and then the text.
					const languageEnd = kind === 'iTXt' ? rest.indexOf(0, 2) : 0;
					const words = kind === 'zTXt' ? rest.subarray(1) : kind === 'iTXt' ? rest.subarray(rest.indexOf(0, languageEnd + 1) + 1) : rest;
					const open = packed ? await inflate(words) : words;
					// It can't be packed again to the same length, so a packed block with a place goes as a whole.
					if (!open) drop = true;
					else if (raw) {
						const block = fromHex(latin.decode(open)), start = word(block, 0, 40);
						const skip = [EXIF_HEAD, XMP_HEAD].find((head) => start.startsWith(head))?.length ?? 0;
						const seen = await cleaned(block, (inner) => start.startsWith('8BIM') ? photoshop(inner) : start.startsWith('\x1c') ? iptc(inner) : raw === 'xmp' || skip === XMP_HEAD.length ? text(inner.slice(skip)) : exif(inner.slice(skip)));
						drop = seen.place || seen.bytes !== null;
					} else if (packed) drop = (await cleaned(open, text)).place;
					else better = (await cleaned(data, (inner) => text(inner.slice(data.length - words.length)))).bytes;
				}
			}
			if (better || drop) {
				const chunk = new Uint8Array(size + 8);
				// A kind nobody knows, spelled so that every reader skips it.
				chunk.set(drop ? new TextEncoder().encode('skIp') : head.subarray(4, 8));
				if (better) chunk.set(better, 4);
				put32(chunk, size + 4, crc32(chunk.subarray(0, size + 4)));
				view.write(at + 4, chunk);
			}
		}
		if (kind === 'IEND') return;
		at += 12 + size;
	}
}

// ---------------------------------------------------------------- WebP and GIF

async function webp(view: View): Promise<void> {
	for (let at = 12; at + 8 <= view.size; ) {
		const head = await view.read(at, 8), kind = word(head, 0), size = new DataView(head.buffer).getUint32(4, true);
		if (at + 8 + size > view.size) return;
		const block = view.slice(at + 8, size);
		if (kind === 'C2PA') view.book.signed = true;
		if (kind === 'EXIF') await each(async () => exif(word(await block.read(0, 6), 0, 6) === EXIF_HEAD ? block.slice(6) : block));
		else if (kind === 'XMP ' || kind === 'C2PA') await each(() => text(block));
		at += 8 + size + (size & 1);
	}
}

async function gif(view: View): Promise<void> {
	const mark = 'XMP DataXMP';
	for (let start = 0; start < view.size; start += WINDOW) {
		const words = latin.decode(await view.read(start, Math.min(WINDOW + mark.length, view.size - start))), at = words.indexOf(mark);
		if (at < 0) continue;
		const from = start + at + mark.length, some = latin.decode(await view.read(from, Math.min(1024 * 1024, view.size - from)));
		const end = [some.indexOf('</x:xmpmeta>'), some.indexOf('<?xpacket end')].find((spot) => spot > 0) ?? 0;
		// Spaces are as good as any letter for the reader that skips this block, and there are no zeros in between.
		if (end > 0) await text(view.slice(from, end));
		return;
	}
}

// ---------------------------------------------------------------- MP4, MOV, 3GP, HEIC, AVIF

const XMP_ID = 'be7acfcb97a942e89c71999491e3afac', CREDENTIALS_ID = 'd8fec3d61b0e483c92975828877ec481';
const PLACE_KEY = /location|gps|latitude|longitude/i;
/** The settings of a GoPro and the serial numbers of camera and lens. */
const PLACE_BOXES = ['\xa9xyz', 'loci'], OWNER_BOXES = ['GPMF', 'CAME', 'LENS'];
/** Tracks beside the picture in which cameras and drones write where they are: GoPro, Android, DJI, Sony. */
const PLACE_TRACKS = ['gpmd', 'camm', 'djmd', 'dbgi', 'rtmd'];
/** A GoPro's note about itself, with its serial number. */
const OWNER_TRACK = 'fdsc';

type Box = { kind: string; at: number; head: number; size: number; body: View };

async function* children(view: View, from = 0): AsyncGenerator<Box> {
	for (let at = from; at + 8 <= view.size; ) {
		const bytes = await view.read(at, Math.min(16, view.size - at)), kind = word(bytes, 4);
		let size = u32(bytes, 0), head = 8;
		if (size === 1 && bytes.length === 16) { size = u64(bytes, 8); head = 16; }
		else if (size === 0) size = view.size - at;
		if (size < head || at + size > view.size) return;
		yield { kind, at, head, size, body: view.slice(at + head, size - head) };
		at += size;
	}
}

/** The box stays and says that it is empty. */
function empty(view: View, box: Box): void {
	view.clear(box.at + box.head, box.size - box.head);
	view.write(box.at + 4, new TextEncoder().encode('free'));
}

async function boxes(view: View): Promise<void> {
	for await (const box of children(view)) {
		if (box.kind === 'moov') await each(() => film(box.body, view));
		else if (box.kind === 'meta') await each(() => meta(box.body, view));
		else if (box.kind === 'uuid') await each(() => named(box.body));
		else if (box.kind === 'mpvd') await each(() => boxes(box.body));
		else if (box.kind === 'sefd') await each(() => behind(box.body, 0));
	}
}

async function named(body: View): Promise<void> {
	const id = Array.from(await body.read(0, 16), (byte) => byte.toString(16).padStart(2, '0')).join('');
	if (id === CREDENTIALS_ID) body.book.signed = true;
	if (id === XMP_ID || id === CREDENTIALS_ID) await text(body.slice(16));
}

/** `moov` and what is in it. `file`: what the addresses in it are counted from. */
async function film(view: View, file: View): Promise<void> {
	let inPieces = false;
	for await (const box of children(view)) if (box.kind === 'mvex') inPieces = true;
	for await (const box of children(view)) {
		if (box.kind === 'udta') await each(() => userData(box.body, file));
		else if (box.kind === 'meta') await each(() => meta(box.body, file));
		else if (box.kind === 'uuid') await each(() => named(box.body));
		else if (box.kind === 'trak') await each(() => track(box.body, file, inPieces));
		// Dashcams: a list of where in the film the places are, and every maker writes them differently.
		else if (box.kind === 'gps ') view.book.place = view.book.left = true;
	}
}

async function userData(view: View, file: View): Promise<void> {
	for await (const box of children(view)) {
		if (PLACE_BOXES.includes(box.kind)) { empty(view, box); view.book.place = true; }
		else if (OWNER_BOXES.includes(box.kind)) empty(view, box);
		else if (box.kind === 'meta') await each(() => meta(box.body, file));
		else if (box.kind === 'XMP_') await each(() => text(box.body));
		else if (box.kind === 'uuid') await each(() => named(box.body));
		// Cameras put a small picture here, with its own Exif.
		else if (box.size > 64 && box.size < 1024 * 1024) await each(() => behind(box.body, 0));
	}
}

async function meta(view: View, file: View): Promise<void> {
	if (view.size < 12) return;
	// QuickTime leaves out the four bytes for the version.
	const from = word(await view.read(4, 4), 0) === 'hdlr' ? 0 : 4;
	const found: Partial<Record<string, Box>> = {};
	for await (const box of children(view, from)) {
		found[box.kind] ??= box;
		if (box.kind === 'xml ') await each(() => text(box.body));
		else if (box.kind === 'uuid') await each(() => named(box.body));
	}
	const { keys, ilst, iinf, iloc, idat } = found;
	if (ilst) await each(() => values(view, ilst, keys));
	if (iinf && iloc) await each(() => items(iinf.body, iloc.body, idat?.body, file));
}

/** The list of values: `keys` says what each one is, or its own four letters do. */
async function values(view: View, list: Box, keys?: Box): Promise<void> {
	const names: string[] = [''];
	if (keys && keys.body.size <= MOST_TEXT) {
		const bytes = await keys.body.read(0, keys.body.size);
		for (let at = 8; at + 8 <= bytes.length; at += Math.max(8, u32(bytes, at))) names.push(word(bytes, at + 8, u32(bytes, at) - 8));
	}
	const gone: Box[] = [], kept: Box[] = [];
	for await (const box of children(list.body)) {
		const number = u32(await list.body.read(box.at + 4, 4), 0);
		const name = PLACE_BOXES.includes(box.kind) ? 'location' : box.kind === '----' ? word(await box.body.read(0, Math.min(box.body.size, 256)), 0, 256) : names[number] ?? '';
		(PLACE_KEY.test(name) ? gone : kept).push(box);
	}
	if (!gone.length) return;
	view.book.place = true;
	const end = Math.max(...gone.concat(kept).map((box) => box.at + box.size));
	if (list.head !== 8 || end > MOST_TEXT) {
		for (const box of gone) list.body.clear(box.at + box.head, box.size - box.head);
		return;
	}
	// The others move up, and the room behind the list becomes an empty box.
	const bytes = await list.body.read(0, end), better = new Uint8Array(8 + end);
	let to = 8;
	better.set(new TextEncoder().encode('ilst'), 4);
	for (const box of kept) { better.set(bytes.subarray(box.at, box.at + box.size), to); to += box.size; }
	put32(better, 0, to);
	put32(better, to, list.size - to);
	better.set(new TextEncoder().encode('free'), to + 4);
	view.write(list.at, better);
	if (list.body.size > end) view.clear(list.at + 8 + end, list.body.size - end);
}

/** HEIC and AVIF: which items are Exif or XMP, and where they are. */
async function items(info: View, places: View, inline: View | undefined, file: View): Promise<void> {
	if (info.size > MOST_TEXT || places.size > MOST_TEXT) return;
	const kinds = new Map<number, 'exif' | 'text'>();
	for await (const box of children(info, (await info.read(0, 1))[0] === 0 ? 6 : 8)) {
		if (box.kind !== 'infe') continue;
		const bytes = await box.body.read(0, Math.min(box.body.size, 1024)), version = bytes[0], at = version === 3 ? 10 : 8;
		if (version < 2) continue;
		const id = version === 3 ? u32(bytes, 4) : u16(bytes, 4), kind = word(bytes, at);
		if (kind === 'Exif') kinds.set(id, 'exif');
		else if (kind === 'mime' && word(bytes, at + 4, 1024).includes('rdf+xml')) kinds.set(id, 'text');
	}
	if (!kinds.size) return;
	const bytes = await places.read(0, places.size), version = bytes[0];
	const [offsetSize, lengthSize, baseSize, indexSize] = [bytes[4] >> 4, bytes[4] & 15, bytes[5] >> 4, version ? bytes[5] & 15 : 0];
	let at = 6;
	const number = (size: number) => {
		if (at + size > bytes.length) throw new RangeError('The list of items ends early');
		const value = size === 8 ? u64(bytes, at) : size === 4 ? u32(bytes, at) : size === 2 ? u16(bytes, at) : 0;
		at += size;
		return value;
	};
	const wide = version === 2 ? 4 : 2;
	for (let left = number(wide); left > 0; left -= 1) {
		const id = number(wide), way = version ? number(2) & 15 : 0;
		at += 2;
		const base = number(baseSize), source = way === 0 ? file : way === 1 ? inline : undefined, parts: View[] = [];
		const kind = kinds.get(id);
		for (let more = number(2); more > 0; more -= 1) {
			number(indexSize);
			const start = base + number(offsetSize), length = number(lengthSize);
			if (kind && source && start + length <= source.size) parts.push(source.slice(start, length || source.size - start));
		}
		if (!kind || !parts.length) continue;
		const item = new View(file.book, parts.flatMap((part) => part['parts']));
		await each(async () => kind === 'text' ? text(item) : exif(item.slice(4 + u32(await item.read(0, 4), 0))));
	}
}

async function track(view: View, file: View, inPieces: boolean): Promise<void> {
	let table: View | undefined;
	const look = async (inner: View): Promise<void> => {
		for await (const box of children(inner)) {
			if (box.kind === 'mdia' || box.kind === 'minf') await look(box.body);
			else if (box.kind === 'udta') await each(() => userData(box.body, file));
			else if (box.kind === 'meta') await each(() => meta(box.body, file));
			else if (box.kind === 'stbl') table = box.body;
		}
	};
	await look(view);
	if (!table) return;
	const parts: Record<string, View> = {};
	for await (const box of children(table)) parts[box.kind] = box.body;
	if (!parts.stsd) return;
	const about = await parts.stsd.read(0, Math.min(parts.stsd.size, 64 * 1024)), kind = word(about, 12);
	const words = ['tx3g', 'text', 'sbtl'].includes(kind);
	if (!words && kind !== OWNER_TRACK && !PLACE_TRACKS.includes(kind) && !(kind === 'mebx' && PLACE_KEY.test(latin.decode(about)))) return;

	const runs = await samples(parts);
	if (!runs) { if (!words && kind !== OWNER_TRACK) view.book.place = view.book.left = true; return; }
	if (words) {
		// Subtitles, unless they are where a drone was.
		const first = runs[0] && runs[0].at + runs[0].length <= file.size ? latin.decode(await file.read(runs[0].at, Math.min(runs[0].length, 4096))) : '';
		if (!/\bGPS\b|latitude|longitude/i.test(first)) return;
	}
	const inside = runs.filter((run) => run.at + run.length <= file.size);
	const ends = await Promise.all([...inside.slice(0, 1), ...inside.slice(-1)].map((run) => file.read(run.at, Math.min(run.length, WINDOW))));
	// Taken out before, for example by the one who sent it here.
	if (!inPieces && ends.length && ends.every((bytes) => bytes.every((byte) => byte === 0))) return;
	if (kind !== OWNER_TRACK) {
		view.book.place = true;
		// The rest of it is listed in the pieces of the film, and those are not read.
		if (inPieces) view.book.left = true;
	}
	for (const run of inside) file.clear(run.at, run.length);
}

/** Where the pieces of a track are. Null: it says so in a way that is not read here. */
async function samples(parts: Record<string, View>): Promise<{ at: number; length: number }[] | null> {
	const { stsz, stsc } = parts, stco = parts.stco ?? parts.co64;
	if (!stsz || !stsc || !stco || stsz.size + stsc.size + stco.size > MOST_TEXT) return null;
	const [sizes, groups, chunks] = [await stsz.read(0, stsz.size), await stsc.read(0, stsc.size), await stco.read(0, stco.size)];
	const same = u32(sizes, 4), count = Math.min(u32(sizes, 8), same ? Infinity : (sizes.length - 12) >> 2), step = parts.stco ? 4 : 8;
	const runs: { at: number; length: number }[] = [];
	const chunkCount = Math.min(u32(chunks, 4), Math.floor((chunks.length - 8) / step)), groupCount = Math.min(u32(groups, 4), Math.floor((groups.length - 8) / 12));
	for (let chunk = 0, group = 0, sample = 0; chunk < chunkCount && sample < count; chunk += 1) {
		while (group + 1 < groupCount && u32(groups, 8 + (group + 1) * 12) <= chunk + 1) group += 1;
		const some = Math.min(groupCount ? u32(groups, 8 + group * 12 + 4) : 0, count - sample);
		let length = same * some;
		if (!same) for (let index = 0; index < some; index += 1) length += u32(sizes, 12 + (sample + index) * 4);
		sample += some;
		const at = step === 4 ? u32(chunks, 8 + chunk * 4) : u64(chunks, 8 + chunk * 8), last = runs[runs.length - 1];
		if (last && last.at + last.length === at) last.length += length;
		else if (length) runs.push({ at, length });
	}
	return runs;
}

// ----------------------------------------------------------------

export type WithoutPlace = {
	/** The file without the place, as long as before. Null: there was nothing to take out. */
	blob: Blob | null;
	/** It said where it was taken. */
	place: boolean;
	/** It still says so: this place can't be taken out. */
	left: boolean;
};

/** What the file is comes from its first bytes. Its name and the type somebody gave it can be wrong. */
export async function takePlaceOut(file: Blob): Promise<WithoutPlace> {
	const book = new Book(file), view = new View(book, [{ at: 0, length: file.size }]);
	if (file.size >= 16) {
		const head = await book.read(0, 16);
		await each(async () => {
			if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) await behind(view, await jpegHead(view));
			else if (word(head, 1, 3) === 'PNG') await png(view);
			else if (word(head, 0) === 'RIFF' && word(head, 8) === 'WEBP') await webp(view);
			else if (word(head, 0, 3) === 'GIF') await gif(view);
			// Older MOV files begin with the film itself.
			else if (['ftyp', 'moov', 'mdat', 'wide', 'free', 'skip', 'pnot'].includes(word(head, 4))) await boxes(view);
			else if (['II', 'MM'].includes(word(head, 0, 2))) await exif(view, true);
			else if (word(head, 0, 8) === 'FUJIFILM') {
				// The raw photo of a Fuji says where it was taken only in the finished JPEG inside it.
				const jpeg = view.slice(u32(await view.read(84, 4), 0));
				if (u16(await jpeg.read(0, 2), 0) === 0xffd8) await jpegHead(jpeg, true);
			}
		});
	}
	if (book.signed && !book.place) return { blob: null, place: false, left: false };
	return { blob: book.patches.length ? book.result() : null, place: book.place, left: book.left };
}
