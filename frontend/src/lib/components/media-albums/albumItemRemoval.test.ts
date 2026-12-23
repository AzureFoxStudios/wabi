import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { normalizeAlbumItem } from '$lib/api/albums';
import { mayOfferItemRemoval } from './albumItemRemoval';

const [UPLOADER, ADDER, ALBUM_OWNER, OTHER] = [3, 7, 9, 11];
const item = { uploadedBy: UPLOADER, addedBy: ADDER };

describe('taking an item out of an album', () => {
	test('the server says who added it, and an older item names nobody', () => {
		expect(normalizeAlbumItem({ added_by: ADDER, uploaded_by: UPLOADER })).toMatchObject(item);
		expect(normalizeAlbumItem({ uploaded_by: UPLOADER }).addedBy).toBeNull();
	});

	test('offered to who added it, who uploaded the file, the album owner and staff', () => {
		for (const person of [ADDER, UPLOADER, ALBUM_OWNER]) expect(mayOfferItemRemoval(item, ALBUM_OWNER, person, false)).toBe(true);
		expect(mayOfferItemRemoval(item, ALBUM_OWNER, OTHER, true)).toBe(true);
	});

	test('not offered to anyone else, nor to an unknown account', () => {
		expect(mayOfferItemRemoval(item, ALBUM_OWNER, OTHER, false)).toBe(false);
		expect(mayOfferItemRemoval({ ...item, addedBy: null }, ALBUM_OWNER, ADDER, false)).toBe(false);
		expect(mayOfferItemRemoval({ ...item, addedBy: null }, null, null, false)).toBe(false);
	});

	const view = readFileSync(new URL('./MediaAlbumsTabImpl.svelte', import.meta.url), 'utf8');

	test('the button of a row reaches the removal: the row calls a prop and sends no event', () => {
		const row = readFileSync(new URL('./AlbumItemRow.svelte', import.meta.url), 'utf8');
		expect(row).toContain('on:click={() => onDelete(item.id)}');
		expect(view).toMatch(/<AlbumItemRow[^]*?onDelete=\{\(\) => void removeItem\(item\.id\)\}[^]*?\/>/);
	});

	test('the album view asks this rule', () => {
		expect(view).toMatch(/function canDeleteItem\([^)]*\): boolean \{\s*return mayOfferItemRemoval\(/);
	});
});
