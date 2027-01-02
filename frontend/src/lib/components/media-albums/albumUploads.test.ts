import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { writable } from 'svelte/store';

// A file goes to the server once and into its album once, also when an answer gets lost on the way.

type Entry = { id: string; albumId: string; attachmentUrl: string; attachmentName: string; caption?: string; spoiler: boolean };
let inAlbum: Record<string, Entry[]>;
let sent: string[];
let asked: string[];
/** What the next request to add ends with. `lost`: the server did it, and nobody hears. `late`: nor did anybody wait for the end of it. */
let ending: 'ok' | 'lost' | 'late' | number;
let looking: 'ok' | 'down' | number;
/** The status that taking out is answered with; 0 when nobody answers. */
let taking: 'ok' | number;
/** A server from before single spoilers takes a file in uncovered, and knows no way to cover it. */
let old: boolean;
/** Covering works, and nobody hears. */
let coverLost: boolean | number;
/** The status a change of words is refused with. */
let wordsEnd: number;
const failed = (status?: number) => Object.assign(new Error('no'), status === undefined ? {} : { status });

mock.module('$lib/authSession', () => ({ getAuthToken: () => 'token' }));
/** Photos lose their place. */
const photoPlaceOut = writable(true);
mock.module('$lib/privacy/photoPlace', () => ({ photoPlaceOut }));
mock.module('$lib/fileLinks/uploadLinks', () => ({ plainUploadUrl: (url: string) => url.split('?')[0] }));
mock.module('./mediaAlbumUpload', () => ({
	uploadAlbumFile: async (_room: string, file: File) => {
		sent.push(file.name);
		return { fileUrl: `/uploads/${sent.length}-${file.name}?sig=new`, fileName: file.name, fileSize: file.size, mimeType: file.type || null };
	}
}));
mock.module('$lib/api', () => ({
	addMediaAlbumItem: async (_token: string, album: string, payload: { attachmentUrl: string; attachmentName: string; caption?: string; spoiler?: boolean }) => {
		asked.push(`${album} ${payload.attachmentName}${payload.caption ? ` “${payload.caption}”` : ''}${payload.spoiler ? ' covered' : ''}`);
		if (typeof ending === 'number') throw failed(ending);
		const entry = { id: `item_${asked.length}`, albumId: album, attachmentUrl: payload.attachmentUrl.split('?')[0], attachmentName: payload.attachmentName, caption: payload.caption, spoiler: !old && payload.spoiler === true };
		(inAlbum[album] ??= []).push(entry);
		if (ending === 'lost' || ending === 'late') throw failed(ending === 'late' ? 408 : undefined);
		return entry;
	},
	setMediaAlbumItemSpoiler: async (_token: string, album: string, item: string, spoiler: boolean) => {
		if (old) throw failed(404);
		const entry = inAlbum[album].find((one) => one.id === item)!;
		entry.spoiler = spoiler;
		if (coverLost) throw failed(coverLost === true ? undefined : coverLost);
		return entry;
	},
	setMediaAlbumItemWords: async (_token: string, album: string, item: string, words: { name: string; caption: string | null }) => {
		if (old) throw failed(404);
		if (wordsEnd) throw failed(wordsEnd);
		const at = inAlbum[album].findIndex((one) => one.id === item);
		return (inAlbum[album][at] = { ...inAlbum[album][at], attachmentName: words.name, caption: words.caption ?? undefined });
	},
	deleteMediaAlbumItem: async (_token: string, album: string, item: string) => {
		if (taking !== 'ok') throw failed(taking || undefined);
		inAlbum[album] = inAlbum[album].filter((one) => one.id !== item);
	},
	listMediaAlbumItems: async (_token: string, album: string) => {
		if (looking !== 'ok') throw failed(looking === 'down' ? undefined : looking);
		return { items: (inAlbum[album] ?? []).map((one) => ({ ...one })) };
	}
}));
const { albumUploads, answered } = await import('./albumUploads');
const file = new File(['x'], 'lake.png', { type: 'image/png' });
const [boats, nets] = ['alb_boats', 'alb_nets'] as unknown as number[];

describe('putting a file into an album', () => {
	beforeEach(() => { inAlbum = {}; sent = []; asked = []; ending = looking = taking = 'ok'; old = false; coverLost = false; wordsEnd = 0; });

	test('it goes in with its words and its cover', async () => {
		const entry = await albumUploads().put('room', boats, file, { caption: 'At dawn', spoiler: true });
		expect(entry.id).toBe('item_1' as never);
		expect(asked).toEqual(['alb_boats lake.png “At dawn” covered']);
	});

	test('a lost answer is looked up before anybody is told that it failed, also when the server did not wait for its own', async () => {
		for (const how of ['lost', 'late'] as const) {
			[inAlbum, sent, asked, ending] = [{}, [], [], how];
			expect((await albumUploads().put('room', boats, file)).id).toBe('item_1' as never);
			expect([sent.length, asked.length]).toEqual([1, 1]);
		}
	});

	test('when nobody can look either, another try finds it and adds nothing twice', async () => {
		const uploads = albumUploads();
		ending = 'lost';
		looking = 'down';
		await expect(uploads.put('room', boats, file)).rejects.toThrow('no');
		await expect(uploads.put('room', boats, file)).rejects.toThrow('no'); // still no line
		ending = 'ok';
		looking = 'ok';
		expect((await uploads.put('room', boats, file)).id).toBe('item_1' as never);
		expect([sent, asked.length]).toEqual([['lake.png'], 1]);
	});

	test('photos lose their place from now on: the next try sends it anew, and the copy of before is out of its album first', async () => {
		const uploads = albumUploads();
		photoPlaceOut.set(false);
		[ending, looking] = ['lost', 'down'];
		await expect(uploads.put('room', boats, file)).rejects.toThrow('no');
		photoPlaceOut.set(true);
		// Still no line: nothing goes before the earlier copy is out.
		await expect(uploads.put('room', boats, file)).rejects.toThrow('no');
		expect(sent).toHaveLength(1);
		[ending, looking] = ['ok', 'ok'];
		await uploads.put('room', boats, file);
		expect(inAlbum[boats as never].map((one: Entry) => one.attachmentUrl)).toEqual(['/uploads/2-lake.png']);
	});

	test('a caption that was changed between two tries is the one that counts', async () => {
		for (const [before, now] of [['At dawn', 'At dusk'], ['At dawn', ''], ['', 'At dusk']]) {
			const uploads = albumUploads();
			[inAlbum, ending, looking] = [{}, 'lost', 'down'];
			await expect(uploads.put('room', boats, file, { caption: before })).rejects.toThrow();
			[ending, looking] = ['ok', 'ok'];
			expect((await uploads.put('room', boats, file, { caption: now })).caption ?? '').toBe(now);
			expect(inAlbum[boats as never].map((one: Entry) => [one.attachmentName, one.caption ?? ''])).toEqual([['lake.png', now]]);
		}
	});

	test('a caption that cannot be changed is told of, and keeps neither the cover nor the next try away', async () => {
		const uploads = albumUploads(), wish = { caption: 'At dusk', spoiler: true };
		[ending, looking] = ['lost', 'down'];
		await expect(uploads.put('room', boats, file, { caption: 'At dawn' })).rejects.toThrow();
		[ending, looking, wordsEnd] = ['ok', 'ok', 403];
		await expect(uploads.put('room', boats, file, wish)).rejects.toMatchObject({ status: 403 });
		expect(inAlbum[boats as never].map((one: Entry) => one.spoiler)).toEqual([true]);
		wordsEnd = 0;
		expect(await uploads.put('room', boats, file, wish)).toMatchObject({ caption: 'At dusk', spoiler: true });
		expect([sent.length, inAlbum[boats as never].length]).toEqual([1, 1]);
	});

	test('a server that failed is asked again, and the file is not sent again', async () => {
		const uploads = albumUploads();
		ending = 500;
		await expect(uploads.put('room', boats, file)).rejects.toThrow('no');
		ending = 'ok';
		await uploads.put('room', boats, file);
		expect([sent, asked.length, inAlbum.alb_boats.length]).toEqual([['lake.png'], 2, 1]);
	});

	test('a no is a no: nobody looks for what was refused', async () => {
		ending = 403;
		looking = 'down';
		await expect(albumUploads().put('room', boats, file)).rejects.toMatchObject({ status: 403 });
	});

	test('an album that was deleted meanwhile does not stop it from going into another one', async () => {
		const uploads = albumUploads();
		ending = 404;
		await expect(uploads.put('room', boats, file)).rejects.toMatchObject({ status: 404 });
		ending = 'ok';
		looking = 404;
		await uploads.put('room', nets, file);
		expect([sent, Object.keys(inAlbum)]).toEqual([['lake.png'], ['alb_nets']]);
	});

	test('what was found instead of answered lies under its cover, or not there at all', async () => {
		ending = 'lost';
		expect((await albumUploads().put('room', boats, file, { spoiler: true })).spoiler).toBe(true);
		old = true;
		await expect(albumUploads().put('room', nets, file, { spoiler: true })).rejects.toMatchObject({ status: 404 });
		expect(inAlbum.alb_nets).toEqual([]);
	});

	test('a second try that wants it covered covers what the first one put in', async () => {
		const uploads = albumUploads();
		ending = 'lost';
		looking = 'down';
		await expect(uploads.put('room', boats, file)).rejects.toThrow('no');
		looking = 'ok';
		expect((await uploads.put('room', nets, file, { spoiler: true })).albumId).toBe('alb_boats' as never);
		expect([inAlbum.alb_boats.map((entry) => entry.spoiler), inAlbum.alb_nets]).toEqual([[true], undefined]);
	});

	test('a cover whose answer got lost is looked up too, and nothing is taken out for it', async () => {
		for (const how of [true, 408]) {
			const uploads = albumUploads();
			[inAlbum, ending, looking, coverLost] = [{}, 'lost', 'down', how];
			await expect(uploads.put('room', boats, file)).rejects.toThrow('no');
			looking = 'ok';
			expect((await uploads.put('room', boats, file, { spoiler: true })).spoiler).toBe(true);
			expect(inAlbum.alb_boats.length).toBe(1);
		}
	});

	test('a copy comes out of its album, or stays because the server says so. Without such an answer nobody takes it for done', async () => {
		const uploads = albumUploads(), copy = { fileUrl: '/uploads/1-lake.png?sig=old' };
		const { id } = await uploads.put('room', boats, file);
		for (const status of [0, 408, 429, 500]) {
			taking = status;
			await expect(uploads.takeOut(boats, copy)).rejects.toThrow('no');
		}
		taking = 403;
		expect([await uploads.takeOut(boats, copy), inAlbum.alb_boats.length]).toEqual([false, 1]);
		// Known already: nobody has to look for it.
		[taking, looking] = ['ok', 'down'];
		expect([await uploads.takeOut(boats, { ...copy, entry: id }), inAlbum.alb_boats]).toEqual([true, []]);
		// Gone is gone: the copy, or its whole album.
		for (const now of ['ok', 404] as const) {
			looking = now;
			expect(await uploads.takeOut(boats, copy)).toBe(true);
		}
	});

	test('whoever is on another server by then sends no more requests with the old key', async () => {
		const uploads = albumUploads();
		ending = 'lost';
		looking = 'down';
		await expect(uploads.put('room', boats, file)).rejects.toThrow('no');
		looking = 'ok';
		let asks = 0;
		// Still here when it starts looking, gone when the answer is there.
		await expect(uploads.put('room', boats, file, { spoiler: true, isCurrent: () => ++asks < 2 })).rejects.toThrow('elsewhere');
		expect(inAlbum.alb_boats.map((entry) => entry.spoiler)).toEqual([false]);
	});

	test('only a no of the server counts as one, not a yes that arrived broken', () => {
		expect([400, 403, 404, 429].map((status) => answered(failed(status)))).toEqual([true, true, true, true]);
		expect([200, 201, 408, 500, 502, undefined].map((status) => answered(failed(status)))).toEqual([false, false, false, false, false, false]);
	});

	test('nothing goes in for somebody who left before the file had arrived', async () => {
		let here = true;
		const work = albumUploads().put('room', boats, file, { isCurrent: () => here });
		here = false;
		await expect(work).rejects.toThrow('nobody waits for it');
		expect(asked).toEqual([]);
	});

	test('another server or account starts from nothing', async () => {
		const uploads = albumUploads();
		ending = 500;
		await expect(uploads.put('room', boats, file)).rejects.toThrow('no');
		uploads.forget();
		ending = 'ok';
		await uploads.put('room', boats, file);
		expect(sent).toEqual(['lake.png', 'lake.png']);
	});
});
