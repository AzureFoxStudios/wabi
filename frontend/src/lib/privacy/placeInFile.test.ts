import { describe, expect, test } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import { takePlaceOut } from './placeInFile';

// The files come from test/fixtures/place/make.py. Their place is invented: 0°, 30° west, in the Atlantic.
const FILES = join(import.meta.dir, '../../../test/fixtures/place');
const names = readdirSync(FILES).filter((name) => !name.endsWith('.py')).sort();
const fixture = (name: string) => new Uint8Array(readFileSync(join(FILES, name)));
const bytesOf = async (blob: Blob) => new Uint8Array(await blob.arrayBuffer());
const text = (bytes: Uint8Array) => Buffer.from(bytes).toString('latin1');
const join8 = (...parts: (Uint8Array | string | number[])[]) => new Uint8Array(Buffer.concat(parts.map((part) => typeof part === 'string' ? Buffer.from(part, 'latin1') : Buffer.from(part))));
const be32 = (value: number) => [value >>> 24, (value >>> 16) & 255, (value >>> 8) & 255, value & 255];
const box = (kind: string, ...parts: (Uint8Array | string | number[])[]) => { const body = join8(...parts); return join8(be32(body.length + 8), kind, body); };
const segment = (kind: number, ...parts: (Uint8Array | string | number[])[]) => { const body = join8(...parts); return join8([0xff, kind, (body.length + 2) >> 8, (body.length + 2) & 255], body); };

/** Without the place, just as long, and nothing left to find in it. */
async function without(bytes: Uint8Array): Promise<Uint8Array> {
	const found = await takePlaceOut(new Blob([bytes as BlobPart], { type: 'image/x' }));
	expect(found).toMatchObject({ place: true, left: false });
	expect(found.blob!.size).toBe(bytes.length);
	expect(found.blob!.type).toBe('image/x');
	const after = await bytesOf(found.blob!);
	expect(await takePlaceOut(new Blob([after as BlobPart]))).toEqual({ blob: null, place: false, left: false });
	return after;
}

/** The place as MP4 and 3GP have it: numbers, not letters. 30.0158° west in 16.16. */
const LOCI = text(new Uint8Array(be32(Math.trunc(-30.0158 * 65536) >>> 0)));
/** Every way the made-up place, the serial number and the owner stand in these files. */
const secrets = [LOCI, 'ATLANTIC', '0,0.2057N', '30,0.9463W', '+00.0034', '-030.0158', 'parked', 'SERIAL-4711', 'Owner Iris', "Iris' computer",
	text(new Uint8Array([...be32(5678), ...be32(100)])), text(new Uint8Array([0x2e, 0x16, 0, 0, 100, 0, 0, 0]))];

/** The part of the file that is the picture or the film, and has to be the same byte by byte. */
function picture(name: string, bytes: Uint8Array): string {
	const all = text(bytes);
	if (name.endsWith('.jpg')) return all.slice(all.indexOf('\xff\xda'));
	if (name.endsWith('.png')) return all.slice(all.indexOf('IDAT'), all.lastIndexOf('IDAT') + 400).split('eXIf')[0].split('tEXt')[0];
	if (name.endsWith('.webp')) return all.slice(0, all.indexOf('EXIF'));
	if (name.endsWith('.tif')) return all.slice(412, 412 + 4608);
	const mdat = all.indexOf('mdat');
	return all.slice(mdat, mdat + new DataView(bytes.buffer, bytes.byteOffset).getUint32(mdat - 4) - 4).split('Exif\0\0')[0].split('\0\0\0\x06')[0];
}

describe('a file from a phone or a camera', () => {
	test('all kinds are here', () => {
		expect(names).toEqual(['fast.mp4', 'film.3gp', 'film.mov', 'film.mp4', 'keys.mov', 'photo.avif', 'photo.jpg', 'photo.png', 'photo.tif', 'photo.webp', 'raw-profiles.png']);
	});

	for (const name of names) test(`${name} loses the place and keeps the picture`, async () => {
		const before = fixture(name), after = await without(before), words = text(after);
		// ImageMagick writes the name of the computer into a PNG as "unknown", so nobody can know what it is.
		expect(secrets.some((secret) => text(before).includes(secret))).toBe(true);
		for (const secret of secrets) if (name !== 'raw-profiles.png' || !secret.includes('computer')) expect(words.includes(secret) ? secret : '').toBe('');
		expect(picture(name, before).length).toBeGreaterThan(200);
		expect(picture(name, after)).toBe(picture(name, before));
		// What an artist or a friend may want to know is still there.
		if (name !== 'keys.mov') expect(words).toContain('Boat');
		if (name.startsWith('photo')) for (const kept of ['(c) Iris', 'Testphone 1']) expect(words).toContain(kept);
	});

	test('every block of a PNG still fits its checksum', async () => {
		for (const name of ['photo.png', 'raw-profiles.png']) {
			const bytes = await without(fixture(name)), view = new DataView(bytes.buffer);
			let kinds = '';
			for (let at = 8; at < bytes.length; at += 12 + view.getUint32(at)) {
				const size = view.getUint32(at);
				expect(view.getUint32(at + 8 + size)).toBe(crc32(bytes.subarray(at + 4, at + 8 + size)));
				kinds += text(bytes.subarray(at + 4, at + 8)) + ' ';
			}
			expect(kinds).toEndWith('IEND ');
		}
	});
});

/** An Exif block with the longest list first, in either byte order. */
function exif(little: boolean, entries: [number, number, Uint8Array][], gps: [number, number, Uint8Array][] = []): Uint8Array {
	const n16 = (value: number) => little ? [value & 255, value >> 8] : [value >> 8, value & 255];
	const n32 = (value: number) => little ? be32(value).reverse() : be32(value);
	const sizes = [0, 1, 1, 2, 4, 8, 1, 1];
	const list = (at: number, some: [number, number, Uint8Array][], next = 0) => {
		let to = at + 2 + some.length * 12 + 4;
		const values: Uint8Array[] = [];
		const rows = some.map(([tag, type, value]) => {
			const row = join8(n16(tag), n16(type), n32(value.length / sizes[type]), value.length > 4 ? n32(to) : join8(value, [0, 0, 0, 0]).subarray(0, 4));
			if (value.length > 4) { values.push(value); to += value.length; }
			return row;
		});
		return join8(n16(some.length), ...rows, n32(next), ...values);
	};
	const main = gps.length ? [...entries, [0x8825, 4, new Uint8Array(4)] as [number, number, Uint8Array]].sort((a, b) => a[0] - b[0]) : entries;
	const size = list(8, main).length;
	for (const entry of main) if (entry[0] === 0x8825) entry[2] = new Uint8Array(n32(8 + size));
	return join8(little ? 'II' : 'MM', n16(42), n32(8), list(8, main), gps.length ? list(8 + size, gps) : []);
}
const ascii = (words: string) => join8(words, [0]);
const jpeg = (...blocks: Uint8Array[]) => join8([0xff, 0xd8], ...blocks, [0xff, 0xda, 0, 2, 1, 2, 3, 0xff, 0, 4, 0xff, 0xd9]);
const app1 = (body: Uint8Array) => segment(0xe1, 'Exif\0\0', body);

describe('places in less usual spots', () => {
	for (const little of [true, false]) test(`Exif ${little ? 'II' : 'MM'}: what comes behind the place moves up and is still right`, async () => {
		const turned = new Uint8Array(little ? [6, 0] : [0, 6]);
		const after = text(await without(jpeg(app1(exif(little, [[0x010e, 2, ascii('A boat')], [0x0112, 3, turned], [0x9999, 2, ascii('behind it')]], [[1, 2, ascii('N')], [2, 5, ascii('LATITUDELATITUDELATITU')]])))));
		expect(after).not.toContain('LATITUDE');
		const start = after.indexOf(little ? 'II*' : 'MM\0*'), view = new DataView(Buffer.from(after.slice(start), 'latin1').buffer.slice(0));
		const bytes = Buffer.from(after.slice(start), 'latin1');
		const n16 = (at: number) => little ? bytes.readUInt16LE(at) : bytes.readUInt16BE(at), n32 = (at: number) => little ? bytes.readUInt32LE(at) : bytes.readUInt32BE(at);
		expect(view.byteLength).toBeGreaterThan(0);
		expect(n16(8)).toBe(3);
		expect([0, 1, 2].map((index) => n16(10 + index * 12))).toEqual([0x010e, 0x0112, 0x9999]);
		expect(n16(10 + 12 + 8)).toBe(6);
		expect(bytes.toString('latin1', n32(10 + 24 + 8), n32(10 + 24 + 8) + 9)).toBe('behind it');
		expect(n32(10 + 36)).toBe(0);
	});

	test('no list of entries is left empty, because some readers call that damaged', async () => {
		const after = text(await without(jpeg(app1(exif(false, [], [[1, 2, ascii('N')]])))));
		expect(after.slice(after.indexOf('MM\0*') + 8)).toStartWith('\0\x01\xea\x1c\0\x07\0\0\0\x04');
	});

	test("Apple's own notes stay, because its HDR pictures need them, and those of other makers go", async () => {
		const made = (note: string) => jpeg(app1(exif(false, [[0x927c, 7, join8(note)]], [[1, 2, ascii('N')]])));
		expect(text(await without(made('Apple iOS\0\0\x01MM headroom')))).toContain('headroom');
		expect(text(await without(made('Panasonic\0\0\0 Bangkok')))).not.toContain('Bangkok');
	});

	test('a moving photo: the film behind the picture says it too', async () => {
		const film = fixture('film.mp4'), after = await without(join8(jpeg(), film));
		expect(text(film)).toContain(LOCI);
		expect(text(after)).not.toContain(LOCI);
		expect(text(after)).toEndWith(text(await without(film)));
	});

	test('the film inside a moving HEIC', async () => {
		expect(text(await without(join8(fixture('photo.avif'), box('mpvd', fixture('film.mp4')))))).not.toContain(LOCI);
	});

	test('a second picture in the same file', async () => {
		expect(text(await without(join8(jpeg(), [0, 0, 0], fixture('photo.jpg'))))).not.toContain('ATLANTIC');
	});

	test('the country of the phone network in a photo from Samsung', async () => {
		expect(text(await without(join8(jpeg(), [0, 0, 0xa1, 0x0a, 8, 0, 0, 0], 'MCC_Data520', 'SEFT')))).toContain('MCC_Data000');
	});

	test('XMP that goes over two blocks, cut in the middle of the place', async () => {
		const head = 'http://ns.adobe.com/xmp/extension/\0' + 'A'.repeat(32) + '\0\0\0\0\0\0\0\0';
		const after = text(await without(jpeg(segment(0xe1, head, '<a x="1" exif:GPSLat'), segment(0xe1, head, 'itude="12,3N" y="2"/>'))));
		expect(after).toContain('<a x="1" ');
		expect(after).toContain(' y="2"/>');
		expect(after).not.toMatch(/GPSLat|12,3N/);
	});

	test('a finished JPEG inside a raw photo', async () => {
		const raw = exif(true, [[0x0201, 4, new Uint8Array(4)]]);
		new DataView(raw.buffer, raw.byteOffset).setUint32(8 + 2 + 8, raw.length, true);
		expect(text(await without(join8(raw, fixture('photo.jpg'))))).not.toContain('ATLANTIC');
	});

	test('the finished JPEG inside a raw photo keeps the notes of the maker', async () => {
		const inner = jpeg(app1(exif(true, [[0x927c, 7, join8('Panasonic\0\0\0 lens data')]], [[1, 2, ascii('N')], [2, 5, ascii('LATITUDELATITUDELATITU')]])));
		const raw = exif(true, [[0x002e, 7, inner]]), after = text(await without(raw));
		expect(after).toContain('lens data');
		expect(after).not.toContain('LATITUDE');
		const fuji = text(await without(join8('FUJIFILMCCD-RAW ', new Uint8Array(68), be32(100), be32(inner.length), new Uint8Array(8), inner)));
		expect(fuji).toContain('lens data');
		expect(fuji).not.toContain('LATITUDE');
	});

	test('bytes that belong to nothing, between two blocks of a JPEG', async () => {
		const place = app1(exif(true, [], [[2, 5, ascii('LATITUDELATITUDELATITU')]]));
		for (const stray of [[0, 0], [0xff, 0, 7], [...new Uint8Array(5000)]]) expect(text(await without(jpeg(segment(0xe0, 'JFIF\0'), new Uint8Array(stray), place)))).not.toContain('LATITUDE');
		// They hide neither the film nor the picture behind them.
		expect(text(await without(join8([0xff, 0xd8], segment(0xe0, 'JFIF\0'), [0, 0], fixture('film.mp4'))))).not.toContain(LOCI);
	});

	test('a signed picture stays as it is, unless there is a place in it', async () => {
		const camera = app1(exif(false, [[0x927c, 7, join8('Panasonic\0\0\0 notes')]])), signed = segment(0xeb, 'JP\0\x01\0\0\0\x01', 'c2pa');
		expect(await takePlaceOut(new Blob([jpeg(camera, signed) as BlobPart]))).toEqual({ blob: null, place: false, left: false });
		expect((await takePlaceOut(new Blob([jpeg(camera) as BlobPart]))).blob).not.toBeNull();
		await without(jpeg(camera, signed, app1(exif(true, [], [[1, 2, ascii('N')]]))));
	});

	test('a text made to take forever does not', async () => {
		const start = performance.now();
		for (const nasty of ['<a:City>', '<a:City ', ' a:City="', '<Group name="ExifGPS">', '"GPS":"', '<a:City></b:City>']) {
			const xmp = nasty.repeat(Math.floor(3_000_000 / nasty.length));
			await takePlaceOut(new Blob([join8('RIFF', [0, 0, 0, 0], 'WEBPXMP ', be32(xmp.length).reverse(), xmp) as BlobPart]));
		}
		const names = Array.from({ length: 250_000 }, (_, index) => `<a${index}:City>`).join('');
		await takePlaceOut(new Blob([join8('RIFF', [0, 0, 0, 0], 'WEBPXMP ', be32(names.length).reverse(), names) as BlobPart]));
		// Many beginnings of a picture, and behind each of them nothing that belongs to one.
		await takePlaceOut(new Blob([join8([0xff, 0xd8, 0xff, 0xda], Buffer.from('ffd8ffe000020000'.repeat(400_000), 'hex')) as BlobPart]));
		expect(performance.now() - start).toBeLessThan(10_000);
	}, 60_000);

	test('XMP in UTF-16', async () => {
		const wide = new Uint8Array(Buffer.from('<a x="1" exif:GPSLatitude="12,3N" y="2"/>', 'utf16le'));
		const after = Buffer.from(await without(join8('RIFF', [0, 0, 0, 0], 'WEBPXMP ', be32(wide.length).reverse(), wide))).subarray(20).toString('utf16le');
		expect(after).toMatch(/^<a x="1" {24,}y="2"\/>$/);
	});

	test('content credentials stay readable JSON', async () => {
		const json = '{"a":"b","exif:GPSLatitude":"12,3N","exif:GPSLongitude":-98.75,"c":1}';
		const after = text(await without(jpeg(segment(0xeb, 'JP\0\x01\0\0\0\x01', json))));
		expect(JSON.parse(after.slice(after.indexOf('{'), after.indexOf('}') + 1))).toEqual({ a: 'b', 'exif:GPSLatitude': '     ', 'exif:GPSLongitude': 0, c: 1 });
	});

	test('a packed XMP block in a PNG', async () => {
		const chunk = (kind: string, body: Uint8Array) => join8(be32(body.length), kind, body, be32(crc32(join8(kind, body))));
		const packed = deflateSync('<a exif:GPSLatitude="12,3N"/>');
		const after = text(await without(join8([137, 80, 78, 71, 13, 10, 26, 10], chunk('IHDR', new Uint8Array(13)), chunk('iTXt', join8('XML:com.adobe.xmp\0\x01\0\0\0', packed)), chunk('IEND', new Uint8Array(0)))));
		expect(after).not.toContain(text(packed));
		expect(after).toContain('skIp');
	});

	test('the description that a Sony camera writes', async () => {
		const xml = '<Device manufacturer="Sony" modelName="Test" serialNo="4711"/><Group name="ExifGPS"><Item name="Latitude" value="12:3:4"/></Group><Item name="Longitude" value="98:7:6"/>';
		const after = text(await without(join8(box('ftyp', 'XAVC'), box('meta', [0, 0, 0, 0], box('hdlr', new Uint8Array(24)), box('xml ', [0, 0, 0, 0], xml)))));
		expect(after).toContain('modelName="Test"');
		expect(after).not.toMatch(/4711|12:3:4|98:7:6/);
	});

	test('a track beside the film in which a camera writes where it is', async () => {
		// The sound of the test film stands in for the track of a GoPro.
		const film = join8(text(fixture('film.mp4')).replace('mp4a', 'gpmd'));
		const after = await without(film), changed = after.filter((byte, at) => byte !== film[at]).length;
		expect(changed).toBeGreaterThan(500);
		// All of the film is before the sound or between it, and none of it went.
		const video = text(film).indexOf('\0\0\x01\xb6');
		expect(video).toBeGreaterThan(0);
		expect(text(after).split('\0\0\x01\xb6').length).toBe(text(film).split('\0\0\x01\xb6').length);
	});

	test('the numbers of a GoPro and its lens go, and that is not called a place', async () => {
		const film = join8(text(fixture('film.mp4')).replace('mp4a', 'fdsc').replace('\xa9xyz', 'LENS').replaceAll('loci', 'free'));
		const { blob, place, left } = await takePlaceOut(new Blob([film as BlobPart]));
		expect({ place, left }).toEqual({ place: false, left: false });
		const after = await bytesOf(blob!);
		expect(after.length).toBe(film.length);
		expect(after.filter((byte, at) => byte !== film[at]).length).toBeGreaterThan(500);
		const small = join8(box('ftyp', 'isomxxxx'), box('moov', box('udta', box('LENS', 'LENS-4711'))));
		expect(text(await bytesOf((await takePlaceOut(new Blob([small as BlobPart]))).blob!))).not.toContain('4711');
	});

	/** A film with a GoPro track of one piece, four bytes long, at the end of the file. */
	const gopro = (more: Uint8Array, chunks = be32(1), tail: number[] = []) => {
		const made = (at: number) => join8(box('ftyp', 'isomxxxx'), box('moov', more, box('trak', box('mdia', box('minf', box('stbl',
			box('stsd', be32(0), be32(1), box('gpmd', new Uint8Array(8))), box('stsz', be32(0), be32(4), be32(9)),
			box('stsc', be32(0), be32(1), be32(1), be32(1), be32(1)), box('stco', be32(0), chunks, be32(at), tail)))))), box('mdat', 'HERE'));
		return made(made(0).length - 4);
	};

	test('a film in pieces: the first places go, and it says that there are more', async () => {
		expect(text(await without(gopro(new Uint8Array(0))))).not.toContain('HERE');
		const { blob, place, left } = await takePlaceOut(new Blob([gopro(box('mvex')) as BlobPart]));
		expect({ place, left }).toEqual({ place: true, left: true });
		expect(text(await bytesOf(blob!))).not.toContain('HERE');
	});

	test('a damaged list of addresses does not lead to the beginning of the file', async () => {
		const file = gopro(new Uint8Array(0), be32(9), [0, 0]), after = await without(file);
		expect(text(after.subarray(0, 16))).toBe(text(file.subarray(0, 16)));
		expect(text(after)).not.toContain('HERE');
	});

	test('a place that nobody can take out is said', async () => {
		const file = join8(box('ftyp', 'isomxxxx'), box('moov', box('gps ', new Uint8Array(16))));
		expect(await takePlaceOut(new Blob([file as BlobPart]))).toEqual({ blob: null, place: true, left: true });
	});
});

describe('what stays as it is', () => {
	test('files without a place, and files it does not know', async () => {
		for (const bytes of [jpeg(), jpeg(app1(exif(true, [[0x010e, 2, ascii('A boat')]]))), join8('%PDF-1.7 /City (Bangkok) GPSLatitude and more'), new Uint8Array(0), join8('II'), new Uint8Array(500).fill(255)]) {
			expect(await takePlaceOut(new Blob([bytes as BlobPart]))).toEqual({ blob: null, place: false, left: false });
		}
	});

	test('damaged files go on as they are, in the same length, and nothing stops', async () => {
		let seed = 7;
		const dice = (most: number) => (seed = (seed * 48271) % 2147483647) % most;
		for (const name of names) for (let round = 0; round < 150; round += 1) {
			const bytes = fixture(name);
			const broken = round % 2 ? bytes.slice(0, dice(bytes.length)) : bytes;
			if (round % 3) for (let more = 0; more < 6; more += 1) broken[dice(broken.length || 1)] = dice(256);
			const { blob } = await takePlaceOut(new Blob([broken as BlobPart]));
			if (blob) expect(blob.size).toBe(broken.length);
		}
	}, 60_000);

	test('of a long film only the description is read', async () => {
		let read = 0;
		class Film extends Blob {
			slice(from?: number, to?: number) {
				const piece = super.slice(from, to), give = piece.arrayBuffer.bind(piece);
				piece.arrayBuffer = () => { read += piece.size; return give(); };
				return piece;
			}
		}
		const film = fixture('film.mp4'), at = text(film).indexOf('moov') - 4;
		const long = new Film([box('ftyp', 'isomxxxx') as BlobPart, box('mdat', new Uint8Array(64 * 1024 * 1024)) as BlobPart, film.slice(at) as BlobPart]);
		const { blob } = await takePlaceOut(long);
		expect(blob!.size).toBe(long.size);
		expect(text(await bytesOf(blob!.slice(-5000)))).not.toContain(LOCI);
		expect(read).toBeLessThan(2 * 1024 * 1024);
	});
});
