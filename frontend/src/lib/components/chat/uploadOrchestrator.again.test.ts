import { beforeEach, describe, expect, mock, test } from 'bun:test';

// The line breaks off between the files, their album and the message, and somebody presses send again.
// What the server has already does not go up a second time, and there is one album, not one for each try.

type Entry = { id: string; albumId: string; attachmentUrl: string; attachmentName: string; caption: string | null; spoiler: boolean };
type Album = { id: string; name: string; createdBy: number; entries: Entry[] };
let albums: Album[] = [];
/** Like the server's, a number is never given twice, also not after an album was deleted. */
let given = 0;
/** What went up, and what the server was asked about albums. */
let sent: string[] = [];
let asked: string[] = [];
/** What was encrypted, and the uploads that were gone on with. */
let sealed: string[] = [];
let wentOn: string[] = [];
/** The requests that get no answer. `lost` ones were done all the same. */
let dead = new Set<string>();
let lost = new Set<string>();
/** What the server does not allow, and what it has no time for. */
let refused = new Set<string>();
let busy = new Set<string>();
/** The key the chat uses now; null for a chat the server can read. */
let epoch: number | null = null;
/** The chat waits for its encryption. */
let waiting = false;
/** This device has no key for the chat. */
let keyless = false;
/** How the chat stood when this device last asked. */
let known: { enabled: boolean; pendingDefault: boolean } | null = null;
let account = 'mira';
/** What happens in the chat while a file is on its way, and the moment something is done: a file arrived, somebody looks for an album, the server said how the chat stands. */
let meanwhile: Record<string, () => void> = {};
let then: Record<string, (stop?: AbortSignal) => void> = {};

class MediaAlbumApiError extends Error { constructor(words: string, readonly status: number) { super(words); } }
const server = async <T>(what: string, work: () => T): Promise<T> => {
	asked.push(what);
	const [kind] = what.split(' ');
	if (dead.has(kind) || dead.has(what)) throw new TypeError('Failed to fetch');
	if (refused.has(kind)) throw new MediaAlbumApiError('Not yours', 403);
	if (busy.has(kind)) throw new MediaAlbumApiError('Too many requests', 429);
	// It can read its albums. An encrypted chat gets nothing more into one; what somebody put in can go out again.
	if ((epoch !== null || waiting) && ['make', 'add', 'words'].includes(kind)) throw new MediaAlbumApiError('Albums are stored server-readable.', 403);
	const done = work();
	if (lost.has(kind)) throw new TypeError('Failed to fetch');
	return done;
};
const album = (id: unknown) => {
	const found = albums.find((one) => one.id === id);
	if (!found) throw new MediaAlbumApiError('Album not found', 404);
	return found;
};
const entry = (id: unknown, item: unknown) => album(id).entries.find((one) => one.id === item)!;
type Wanted = { isCurrent?: () => boolean; signal?: AbortSignal };
/** Asked before every request, like the real ones. */
const still = (wanted: Wanted = {}) => { if (wanted.signal?.aborted || wanted.isCurrent?.() === false) throw new Error('Upload context changed'); };

const session = await import('$lib/authSession');
/** The key of this window is that of account 1. In another window of this browser account 2 signed in since. */
const KEY = `key.${btoa(JSON.stringify({ sub: '1' }))}.of-mira`;
mock.module('$lib/authSession', () => ({ ...session, getAuthToken: () => KEY, getStoredDbUserId: () => 2 }));
mock.module('$lib/composerDraftState', () => ({ composerDraftRealm: () => account }));
mock.module('$lib/fileLinks/uploadLinks', () => ({ plainUploadUrl: (url: string) => url }));
const ask = () => (known = { enabled: epoch !== null, pendingDefault: waiting });
mock.module('$lib/e2ee', () => ({
	getE2eeRoomStatus: async () => ask(),
	storedE2eeRoomStatus: () => known,
	encryptAttachmentForChannel: async (_room: string, file: File, before?: { metadata: { epoch: number } }) => {
		ask();
		then.ask?.();
		if (waiting || keyless) throw new Error('This device cannot encrypt it.');
		if (epoch === null) return null;
		if (before?.metadata.epoch === epoch) return before;
		sealed.push(`${file.name}.${epoch}`);
		return { file: new File(['sealed'], `${file.name}.${epoch}`), metadata: { epoch, fileId: crypto.randomUUID() } };
	}
}));
mock.module('./smallCopy', () => ({ addSmallCopy: async () => undefined, makeSmallCopy: async () => null }));
class UploadRefusedError extends Error {}
mock.module('./uploadResumable', () => ({
	UploadRefusedError,
	untilAnswered: (ask: () => unknown) => ask(),
	uploadFileResumable: async (file: File, _room: string, _progress: unknown, held: { uploadId?: string } | boolean) => {
		if (typeof held === 'object') {
			if (held.uploadId) wentOn.push(held.uploadId);
			held.uploadId ??= `half of ${file.name}`;
		}
		if (dead.has(file.name)) throw new TypeError('Failed to fetch');
		meanwhile[file.name]?.();
		if (epoch !== null && !/\.\d+$/.test(file.name)) throw new UploadRefusedError('This conversation uses experimental encryption.');
		sent.push(file.name);
		then[file.name]?.();
		return { fileUrl: `/uploads/${sent.length}-${file.name}`, fileName: file.name, fileSize: file.size };
	}
}));
mock.module('$lib/api', () => ({
	MediaAlbumApiError,
	createMediaAlbum: (_token: string, wish: { name: string }) => server('make', () => {
		const made = { id: `alb_${++given}`, name: wish.name, createdBy: 1, entries: [] };
		albums.push(made);
		return made;
	}),
	listMediaAlbums: () => server('list', () => albums.map((one) => ({ ...one, itemCount: one.entries.length }))),
	checkMediaAlbum: (_token: string, id: string, stop?: AbortSignal) => server('look', () => { then.look?.(stop); album(id); }),
	listMediaAlbumItems: async (_token: string, id: string, _most: number, wanted?: Wanted) => { still(wanted); return server('items', () => ({ items: [...album(id).entries] })); },
	addMediaAlbumItem: (_token: string, id: string, wish: Partial<Entry>) => server(`add ${wish.attachmentName}`, () => {
		const added = { spoiler: false, caption: null, ...wish, id: `item_${asked.length}`, albumId: id } as Entry;
		album(id).entries.push(added);
		then[`add ${wish.attachmentName}`]?.();
		return added;
	}),
	setMediaAlbumItemSpoiler: (_token: string, id: string, item: string, spoiler: boolean) => server('cover', () => Object.assign(entry(id, item), { spoiler })),
	setMediaAlbumItemWords: (_token: string, id: string, item: string, words: { caption: string | null }) => server('words', () => Object.assign(entry(id, item), { caption: words.caption })),
	deleteMediaAlbumItem: async (_token: string, id: string, item: string, wanted?: Wanted) => {
		still(wanted);
		return server('take out', () => {
			if (!entry(id, item)) throw new MediaAlbumApiError('Album item not found', 404);
			album(id).entries = album(id).entries.filter((one) => one.id !== item);
			then['take out']?.();
		});
	}
}));

const { notPosted, orchestrateUpload } = await import('./uploadOrchestrator');
const { albumIsGone, FileNotSealedError, NoAlbumHereError } = await import('./uploadFailure');
const { photoPlaceOut } = await import('$lib/privacy/photoPlace');

const photos = () => ['lake.png', 'boat.png', 'pier.png'].map((name) => new File([name], name, { type: 'image/png' }));
let files: File[] = [];
let made: unknown[] = [];
/** What they were told stays in an album. */
let stays: string[] = [];
/** One press of send. */
const press = (more: Record<string, unknown> = {}) => orchestrateUpload({
	files, channelId: 'garden', channelType: 'text', dmChannelId: undefined, dmOtherDbUserId: null, authToken: 'token', messageInput: '', replyToId: undefined,
	markAsSpoiler: false, captionEntities: [], createAlbum: false, albumName: '', albumNameSuggested: false, albumScopeType: null, albumScopeId: null, targetAlbum: null,
	onAlbumMade: (one) => { made.push(one); }, onEarlierCopyStays: (file, name) => { stays.push(`${file} in ${name}`); }, getCompressionMetadata: () => undefined, onProgress: () => {}, ...more
});
const summer = { createAlbum: true, albumName: 'Summer', albumScopeType: 'channel', albumScopeId: 'garden' };
const pictures = (one: Album) => one.entries.map(({ attachmentUrl, caption, spoiler }) => `${attachmentUrl}${caption ? ` “${caption}”` : ''}${spoiler ? ' covered' : ''}`);
type Sent = { fileUrl: string; attachmentEncryption?: { epoch: number; fileId: string } };

beforeEach(() => {
	files = photos();
	albums = []; given = 0; sent = []; asked = []; made = []; stays = []; sealed = []; wentOn = []; dead = new Set(); lost = new Set(); refused = new Set(); busy = new Set(); epoch = null; waiting = keyless = false; known = null; account = 'mira'; meanwhile = {}; then = {};
	photoPlaceOut.set(true);
});

describe('send pressed again after the line broke off', () => {
	test('what is up already stays up, and only the rest goes', async () => {
		dead.add('pier.png');
		await expect(press()).rejects.toThrow('fetch');
		dead.clear();
		const message = await press();
		expect(sent).toEqual(['lake.png', 'boat.png', 'pier.png']);
		expect((message.options.files as Sent[]).map(({ fileUrl }) => fileUrl)).toEqual(['/uploads/1-lake.png', '/uploads/2-boat.png', '/uploads/3-pier.png']);
	});

	test('it goes up again for another account, another room, and once photos shall lose their place', async () => {
		files = [files[0]];
		photoPlaceOut.set(false);
		await press();
		await press();
		expect(sent).toHaveLength(1);
		photoPlaceOut.set(true);
		await press();
		account = 'nora';
		await press();
		await press({ channelId: 'attic' });
		expect(sent).toHaveLength(4);
	});

	test('each photo remembers how it went up: one that kept its place goes up again, also when the choice changed in the middle of a try', async () => {
		then = { 'lake.png': () => photoPlaceOut.set(false) };
		dead.add('pier.png');
		await expect(press()).rejects.toThrow('fetch');
		[then, dead] = [{}, new Set()];
		photoPlaceOut.set(true);
		await press();
		expect(sent).toEqual(['lake.png', 'boat.png', 'boat.png', 'pier.png']);
	});

	test('in an encrypted chat with the key it went up with, and never when it went up readable or for an older key', async () => {
		files = [files[0]];
		const chat = { channelType: 'dm' };
		await press(chat);
		expect(sent).toEqual(['lake.png']);
		// Encryption was turned on in between.
		epoch = 1;
		const first = (await press(chat)).options as Sent;
		const again = (await press(chat)).options as Sent;
		expect(sent).toEqual(['lake.png', 'lake.png.1']);
		expect(again).toEqual(first);
		epoch = 2;
		expect((await press(chat)).options).toMatchObject({ fileUrl: '/uploads/3-lake.png.2', attachmentEncryption: { epoch: 2 } });
	});

	test('an encrypted one that broke off goes on where it stopped, in the same chat and with the same key', async () => {
		files = [files[0]];
		epoch = 1;
		dead = new Set(['lake.png.1', 'lake.png.2']);
		const tries = [{}, {}, { channelId: 'attic' }, {}];
		for (const more of tries) await expect(press({ channelType: 'dm', ...more })).rejects.toThrow('fetch');
		// The one for another chat is made for that chat, and in between nothing is kept for both.
		expect(sealed).toEqual(['lake.png.1', 'lake.png.1', 'lake.png.1']);
		expect(wentOn).toEqual(['half of lake.png.1']);
		epoch = 2;
		await expect(press({ channelType: 'dm' })).rejects.toThrow('fetch');
		expect(sealed).toHaveLength(4);
		dead.clear();
		expect((await press({ channelType: 'dm' })).options).toMatchObject({ fileUrl: '/uploads/1-lake.png.2', attachmentEncryption: { epoch: 2 } });
		expect(sealed).toHaveLength(4);
		expect(wentOn).toEqual(['half of lake.png.1', 'half of lake.png.2']);
	});
});

describe('encryption that begins, or gets a new key, while files are going up', () => {
	const chat = { channelType: 'dm' };
	const keys = ({ options }: { options: Record<string, unknown> }) => (options.files as Sent[]).map(({ attachmentEncryption }) => attachmentEncryption?.epoch);

	test('the message takes every file as the chat is by then, and only the older ones go up once more', async () => {
		then = { 'boat.png': () => { epoch = 1; } };
		const shown: number[] = [];
		expect(keys(await press({ ...chat, onProgress: (pct: number) => shown.push(pct) }))).toEqual([1, 1, 1]);
		expect(sent).toEqual(['lake.png', 'boat.png', 'pier.png.1', 'lake.png.1', 'boat.png.1']);
		expect(Math.max(...shown)).toBe(100);
		then = { 'boat.png.2': () => { epoch = 3; } };
		epoch = 2; sent = [];
		expect(keys(await press(chat))).toEqual([3, 3, 3]);
		expect(sent).toEqual(['lake.png.2', 'boat.png.2', 'pier.png.3', 'lake.png.3', 'boat.png.3']);
	});

	test('the server stops taking readable files: the one on its way goes up once more by itself, and so does what was up', async () => {
		meanwhile = { 'boat.png': () => { epoch = 1; } };
		expect(keys(await press(chat))).toEqual([1, 1, 1]);
		expect(sent).toEqual(['lake.png', 'boat.png.1', 'pier.png.1', 'lake.png.1']);
		// On their way into an album: that there is none is the first thing to say.
		epoch = null; sent = []; meanwhile = { 'hill.png': () => { epoch = 2; } };
		files = [new File(['hill'], 'hill.png', { type: 'image/png' })];
		await expect(press({ ...summer, ...chat })).rejects.toBeInstanceOf(NoAlbumHereError);
		expect([sent, asked]).toEqual([[], []]);
	});

	test('there are no albums in an encrypted chat: no picture goes into one, and the next press sends them without', async () => {
		then = { 'lake.png': () => { epoch = 1; } };
		await expect(press({ ...summer, ...chat })).rejects.toBeInstanceOf(NoAlbumHereError);
		expect([sent, asked]).toEqual([['lake.png'], []]);
		expect(keys(await press(chat))).toEqual([1, 1, 1]);
	});

	/** They sent them into an album of this chat, with words. */
	const lake = { ...summer, ...chat, messageInput: 'By the lake' };
	/** It ends because there is no album here; the name of the one that still has some of them. */
	const noAlbum = async (work: Promise<unknown>): Promise<string | null> => {
		const error = await work.then(() => null, (why) => why);
		expect(error).toBeInstanceOf(NoAlbumHereError);
		return error.stillIn ?? null;
	};

	test('all pictures are in the album by then: they come out of it again, and the next press sends them encrypted', async () => {
		await press(lake);
		expect(albums.map(pictures)).toEqual([['/uploads/1-lake.png “By the lake”', '/uploads/2-boat.png “By the lake”', '/uploads/3-pier.png “By the lake”']]);
		// The message did not go: the message box begins once more, with the same files.
		epoch = 1; asked = [];
		expect(await noAlbum(press({ ...lake, targetAlbum: made[0] }))).toBeNull();
		expect([albums.map(pictures), asked]).toEqual([[[]], ['take out', 'take out', 'take out']]);
		expect(keys(await press(chat))).toEqual([1, 1, 1]);
		expect(asked).toHaveLength(3);
	});

	test('only some of them are in by then: those come out too', async () => {
		then = { 'add lake.png': () => { epoch = 1; } };
		expect(await noAlbum(press(lake))).toBeNull();
		expect(albums.map(pictures)).toEqual([[]]);
		expect(keys(await press(chat))).toEqual([1, 1, 1]);
	});

	test('the line broke off halfway and the chat is encrypted when they press again: a picture nobody heard about comes out as well', async () => {
		lost = new Set(['add']); dead = new Set(['items']);
		await expect(press(lake)).rejects.toThrow('fetch');
		expect(albums.map(pictures)).toEqual([['/uploads/1-lake.png “By the lake”']]);
		lost.clear(); dead.clear(); epoch = 1;
		// The message box knows how the chat stands by then, and wants no album.
		expect(keys(await press(chat))).toEqual([1, 1, 1]);
		expect(albums.map(pictures)).toEqual([[]]);
	});

	test('the server makes no album there any more: that is the encryption, or the wait for it, and every other no stays what it is', async () => {
		for (const begin of [() => { epoch = 1; }, () => { waiting = true; }]) {
			[files, asked, then] = [photos(), [], { 'pier.png': begin }];
			epoch = null;
			expect(await noAlbum(press(lake))).toBeNull();
			expect(asked).toEqual(['make']);
		}
		[then, waiting, refused] = [{}, false, new Set(['make'])];
		await expect(press(lake)).rejects.toMatchObject({ status: 403 });
	});

	test('what does not come out is said with the name of its album, and the next press tries again before anything goes', async () => {
		await press(lake);
		epoch = 1;
		for (const [no, more] of [[dead, lake], [busy, chat]] as const) {
			no.add('take');
			expect(await noAlbum(press(more))).toBe('Summer');
			no.clear();
		}
		expect([sent.length, albums[0].entries.length]).toEqual([3, 3]);
		expect(keys(await press(chat))).toEqual([1, 1, 1]);
		expect(albums.map(pictures)).toEqual([[]]);
		// The server does not let them take anything out. The next press tries again too, and then the message goes, and they hear what stays.
		[files, epoch, asked] = [photos(), null, []];
		await press(lake);
		[epoch, refused] = [1, new Set(['take'])];
		expect(await noAlbum(press(chat))).toBe('Summer');
		expect(keys(await press(chat))).toEqual([1, 1, 1]);
		expect([asked.filter((what) => what === 'take out').length, stays]).toEqual([6, ['lake.png in Summer']]);
	});

	test('a chat that waits for its encryption, or a device without a key: no file goes up, and the album is empty again all the same', async () => {
		for (const cannot of [() => { waiting = true; }, () => { epoch = 1; keyless = true; }]) {
			[files, epoch, waiting, sent] = [photos(), null, false, []];
			await press(lake);
			cannot();
			await expect(press(chat)).rejects.toBeInstanceOf(FileNotSealedError);
			expect([sent.length, albums.at(-1)!.entries]).toEqual([3, []]);
		}
	});

	test('the message itself did not go: where the chat is encrypted by now nothing stays in the album, and otherwise the pictures wait there for the next press', async () => {
		for (const [begin, left] of [[() => {}, 3], [() => { epoch = 1; }, 0], [() => { waiting = true; }, 0]] as const) {
			[files, epoch, waiting] = [photos(), null, false];
			await press(lake);
			begin();
			// A message asks how the chat stands before it goes.
			ask();
			await notPosted(files, 'attic');
			expect(albums.at(-1)!.entries).toHaveLength(3);
			await notPosted(files, 'garden');
			expect(albums.at(-1)!.entries).toHaveLength(left);
		}
		[files, epoch, waiting] = [photos(), null, false];
		await press(lake);
		epoch = 1;
		ask();
		dead.add('take');
		expect(await noAlbum(notPosted(files, 'garden'))).toBe('Summer');
	});

	test('they look at another room meanwhile: every picture still comes out. Stop, or another account, ends it', async () => {
		const stop = new AbortController();
		let here = true;
		for (const [change, more, left] of [
			[() => { here = false; }, { isCurrent: () => here }, 0],
			[() => { stop.abort(); }, { signal: stop.signal }, 2],
			[() => { account = 'nora'; }, {}, 2]
		] as const) {
			[files, epoch, then] = [photos(), null, {}];
			await press(lake);
			[epoch, then] = [1, { 'take out': change }];
			expect(await noAlbum(press({ ...lake, ...more }))).toBe(left ? 'Summer' : null);
			expect(albums.at(-1)!.entries).toHaveLength(left);
		}
	});

	test('they went to another room before the server had said how the chat stands: the pictures come out all the same, and no file goes up', async () => {
		await press(lake);
		let here = true;
		[epoch, then] = [1, { ask: () => { here = false; } }];
		await expect(press({ ...chat, isCurrent: () => here })).rejects.toThrow('changed');
		expect([albums.map(pictures), sent.length]).toEqual([[[]], 3]);
	});

	test('a chat that was encrypted a moment ago gets no readable file, whatever the server says now', async () => {
		epoch = 1;
		then = { 'lake.png.1': () => { epoch = null; } };
		await expect(press(chat)).rejects.toThrow('not encrypted');
		expect(sent).toEqual(['lake.png.1']);
	});
});

describe('the album of pictures that did not get through at once', () => {
	test('the first try asks for nothing more than before: one album, and each picture into it', async () => {
		expect((await press(summer)).text).toBe('Shared 3 photos in album "Summer"');
		expect(asked).toEqual(['make', 'add lake.png', 'add boat.png', 'add pier.png']);
		expect(made).toEqual([{ id: 'alb_1', name: 'Summer' }]);
	});

	test('one album, and each picture in it once', async () => {
		dead = new Set(['add boat.png']);
		await expect(press(summer)).rejects.toThrow('fetch');
		// The message box goes on with the album it was told about. So does a try that was not told.
		for (const targetAlbum of [made[0], null]) {
			dead = new Set(targetAlbum ? ['add pier.png'] : []);
			await press({ ...summer, targetAlbum }).catch(() => {});
		}
		expect(albums.map(pictures)).toEqual([['/uploads/1-lake.png', '/uploads/2-boat.png', '/uploads/3-pier.png']]);
		expect(sent).toHaveLength(3);
	});

	test('the answer to the new album got lost: it is looked for before a second one is made', async () => {
		albums = [{ id: 'alb_theirs', name: 'Summer', createdBy: 2, entries: [] }];
		lost = new Set(['make']);
		await press(summer);
		expect(albums.map(pictures)).toEqual([[], ['/uploads/1-lake.png', '/uploads/2-boat.png', '/uploads/3-pier.png']]);
		// Nobody could look either.
		dead = new Set(['list']);
		await expect(press({ ...summer, albumName: 'Autumn' })).rejects.toThrow('fetch');
		dead.clear(); lost.clear();
		await press({ ...summer, albumName: 'Autumn' });
		expect(albums.map(({ name, entries }) => [name, entries.length])).toEqual([['Summer', 0], ['Summer', 3], ['Autumn', 3]]);
	});

	test('its suggested name changed meanwhile: the one that was asked for first is still looked for, under the name it got', async () => {
		const suggested = (albumName: string) => ({ ...summer, albumName, albumNameSuggested: true });
		lost = new Set(['make']);
		dead = new Set(['list']);
		await expect(press(suggested('Garden - at the lake'))).rejects.toThrow('fetch');
		dead.clear(); lost.clear();
		expect((await press(suggested('Garden'))).text).toBe('Shared 3 photos in album "Garden - at the lake"');
		expect(albums.map(({ name, entries }) => [name, entries.length])).toEqual([['Garden - at the lake', 3]]);
		expect(made).toEqual([{ id: 'alb_1', name: 'Garden - at the lake' }]);
	});

	test('they left the room while it was being made: the pictures go into it later, whatever name is suggested by then', async () => {
		const suggested = (albumName: string) => ({ ...summer, albumName, albumNameSuggested: true });
		let here = true;
		const leave = () => { here = false; return false; };
		await expect(press({ ...suggested('Garden - at the lake'), onAlbumMade: leave, isCurrent: () => here })).rejects.toThrow('changed');
		await press(suggested('Garden'));
		expect(albums.map(({ name, entries }) => [name, entries.length])).toEqual([['Garden - at the lake', 3]]);
	});

	test('somebody saw it as the chosen one and picked a new one all the same: then there are two', async () => {
		const suggested = (albumName: string) => ({ ...summer, albumName, albumNameSuggested: true });
		await press({ ...suggested('Garden - at the lake'), onAlbumMade: () => true });
		await press(suggested('Garden'));
		expect(albums.map(({ name, entries }) => [name, entries.length])).toEqual([['Garden - at the lake', 3], ['Garden', 3]]);
	});

	test('photos lose their place from now on: the new copy takes the place of the one that still has it', async () => {
		photoPlaceOut.set(false);
		dead = new Set(['add pier.png']);
		await expect(press(summer)).rejects.toThrow('fetch');
		photoPlaceOut.set(true);
		// The line breaks off once more, just before the earlier copy is taken out.
		dead = new Set(['take']);
		await expect(press(summer)).rejects.toThrow('fetch');
		dead.clear();
		await press(summer);
		expect(albums.map(pictures)).toEqual([['/uploads/4-lake.png', '/uploads/5-boat.png', '/uploads/6-pier.png']]);
		expect(sent).toHaveLength(6);
		// Nothing is left to take out.
		asked = [];
		await press(summer);
		expect(asked).toEqual(['list']);
	});

	test('the server does not let them take the earlier copies out: the pictures still get there, and they hear it once', async () => {
		photoPlaceOut.set(false);
		await press(summer);
		photoPlaceOut.set(true);
		refused = new Set(['take']);
		await press(summer);
		expect([albums[0].entries.length, stays]).toEqual([6, ['lake.png in Summer']]);
	});

	test('the server has no time to take the earlier copy out: the next press does it, and nobody is told anything else', async () => {
		photoPlaceOut.set(false);
		files = [files[0]];
		await press(summer);
		photoPlaceOut.set(true);
		busy = new Set(['take']);
		await expect(press(summer)).rejects.toMatchObject({ status: 429 });
		busy.clear();
		await press(summer);
		expect([albums.map(pictures), stays]).toEqual([[['/uploads/2-lake.png']], []]);
	});

	test('somebody typed another name meanwhile: the pictures go into an album of that name', async () => {
		lost = new Set(['make']);
		dead = new Set(['list']);
		await expect(press(summer)).rejects.toThrow('fetch');
		dead.clear(); lost.clear();
		expect((await press({ ...summer, albumName: 'Autumn' })).text).toBe('Shared 3 photos in album "Autumn"');
		expect(albums.map(({ name, entries }) => [name, entries.length])).toEqual([['Summer', 0], ['Autumn', 3]]);
	});

	test('another album and back again: each of them has a picture once', async () => {
		albums = ['alb_a', 'alb_b'].map((id) => ({ id, name: id, createdBy: 2, entries: [] }));
		dead = new Set(['add boat.png']);
		for (const id of ['alb_a', 'alb_b']) await expect(press({ ...summer, targetAlbum: { id, name: id } })).rejects.toThrow('fetch');
		dead.clear();
		await press({ ...summer, targetAlbum: { id: 'alb_a', name: 'alb_a' } });
		expect(albums.map(pictures)).toEqual([['/uploads/1-lake.png', '/uploads/2-boat.png', '/uploads/3-pier.png'], ['/uploads/1-lake.png']]);
	});

	test('all pictures are in and only the message is missing: one look says whether the album is still there', async () => {
		await press(summer);
		asked = [];
		const again = { ...summer, targetAlbum: made[0] };
		let heard: AbortSignal | undefined;
		then = { look: (stop) => { heard = stop; } };
		const { signal } = new AbortController();
		await press({ ...again, signal });
		expect(asked).toEqual(['look']);
		expect(heard).toBe(signal);
		// Nobody can look, or the answer is about something else: the message still goes, and waits for the connection if it has to.
		dead = new Set(['look']);
		expect((await press(again)).options.files).toHaveLength(3);
		dead.clear();
		for (const status of [403, 408, 429, 500]) {
			then = { look: () => { throw new MediaAlbumApiError('Not now', status); } };
			expect((await press(again)).options.files).toHaveLength(3);
		}
		then = {};
		albums = [];
		expect(albumIsGone(await press(again).then(() => null, (error) => error))).toBe(true);
	});

	test('a caption or a cover that came with the second try reaches the album too', async () => {
		await press(summer);
		await press({ ...summer, messageInput: 'By the lake', markAsSpoiler: true });
		expect(albums.map(pictures)).toEqual([['/uploads/1-lake.png “By the lake” covered', '/uploads/2-boat.png “By the lake” covered', '/uploads/3-pier.png “By the lake” covered']]);
	});

	test('what a caption hides is not to be read in the album, and lies under the cover of the picture where there is one', async () => {
		const secret = { ...summer, messageInput: 'By the lake with ||Rose||' };
		const sentence = (await press(secret)).text;
		expect([sentence, pictures(albums[0])[0]]).toEqual(['By the lake with ||Rose||', '/uploads/1-lake.png “By the lake with •••”']);
		await press({ ...secret, markAsSpoiler: true });
		expect(pictures(albums[0])[0]).toBe('/uploads/1-lake.png “By the lake with Rose” covered');
	});

	test('deleted meanwhile: a new one takes all of them, but one that somebody picked is not made again', async () => {
		await press(summer);
		albums = [];
		await press(summer);
		expect(albums.map(pictures)).toEqual([['/uploads/1-lake.png', '/uploads/2-boat.png', '/uploads/3-pier.png']]);
		const gone = await press({ ...summer, targetAlbum: { id: 'alb_9', name: 'Trip' } }).then(() => null, (error) => error);
		expect(albumIsGone(gone)).toBe(true);
		expect(albums).toHaveLength(1);
		expect(sent).toHaveLength(3);
	});
});
