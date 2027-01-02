import { describe, expect, test } from 'bun:test';
import { normalizeAlbumItem } from '$lib/api/albums';
import { managesAlbumByRank, mayOfferItemRemoval } from './albumItemRemoval';

const [UPLOADER, ADDER, ALBUM_OWNER, OTHER] = [3, 7, 9, 11];
const item = { uploadedBy: UPLOADER, addedBy: ADDER };

describe('deleting an album and putting it in order', () => {
	test('whoever made it, and staff who stand above them', () => {
		const may = (role: string | null, creatorRole?: string, person: number | null = OTHER, switched = false) => managesAlbumByRank(ALBUM_OWNER, person, role, creatorRole, switched);
		expect(may('member', 'owner', ALBUM_OWNER)).toBe(true);
		expect([may('mod', 'member'), may('admin', 'mod'), may('owner', 'admin')]).toEqual([true, true, true]);
		expect([may('mod', 'mod'), may('mod', 'admin'), may('member', 'member'), may(null, 'member'), may('owner', 'member', null)]).toEqual([false, false, false, false, false]);
		expect([may('admin', 'admin'), may('admin', 'admin', OTHER, true)]).toEqual([false, true]);
	});
});

describe('taking an item out of an album', () => {
	test('the server says who added it, and an older item names nobody', () => {
		expect(normalizeAlbumItem({ added_by: ADDER, uploaded_by: UPLOADER })).toMatchObject(item);
		expect(normalizeAlbumItem({ uploaded_by: UPLOADER }).addedBy).toBeNull();
	});

	test('offered to who added it, who uploaded the file and the album owner', () => {
		for (const person of [ADDER, UPLOADER, ALBUM_OWNER]) expect(mayOfferItemRemoval(item, ALBUM_OWNER, person, 'member', 'admin')).toBe(true);
	});

	test('offered to staff who stand above the uploader, and to nobody beside or below them', () => {
		const may = (role: string | null, uploaderRole?: string) => mayOfferItemRemoval(item, ALBUM_OWNER, OTHER, role, uploaderRole);
		expect(may('mod', 'member')).toBe(true);
		expect(may('mod')).toBe(true); // somebody who left the server
		expect(may('admin', 'mod')).toBe(true);
		expect(may('owner', 'admin')).toBe(true);
		expect(may('mod', 'mod')).toBe(false);
		expect(may('admin', 'admin')).toBe(false);
		expect(may('admin', 'owner')).toBe(false);
		expect(may('member', 'member')).toBe(false);
		expect(may(null, 'member')).toBe(false);
	});

	test('when nobody knows who uploaded it, staff are not offered it, and the server owner is', () => {
		const unknown = { uploadedBy: 0, addedBy: null };
		expect(mayOfferItemRemoval(unknown, ALBUM_OWNER, OTHER, 'admin', undefined)).toBe(false);
		expect(mayOfferItemRemoval(unknown, ALBUM_OWNER, OTHER, 'owner', undefined)).toBe(true);
	});

	test('not offered to anyone else, nor to an unknown account', () => {
		expect(mayOfferItemRemoval({ ...item, addedBy: null }, ALBUM_OWNER, ADDER, 'member', 'member')).toBe(false);
		expect(mayOfferItemRemoval({ ...item, addedBy: null }, null, null, 'owner', 'member')).toBe(false);
	});
});
