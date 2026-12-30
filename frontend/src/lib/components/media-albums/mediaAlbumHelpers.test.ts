import { expect, test } from 'bun:test';
import type { MediaAlbum } from '$lib/api/albums';
import { albumState, cardsToFill } from './mediaAlbumHelpers';

const album = (id: number, updatedAt = 1, itemCount = 1) => ({ id, updatedAt, itemCount }) as MediaAlbum;

test('the pictures of an album are fetched once, again after it changed, and again when they did not come', () => {
	const pictures: Record<number, unknown[]> = { 1: [], 2: ['a'], 3: ['b'] };
	const states = { 1: albumState(album(1)), 2: albumState(album(2)), 3: albumState(album(3)) };
	const wanted = (...albums: MediaAlbum[]) => cardsToFill(albums, pictures, states).map(({ id }) => id);
	expect(wanted(album(1), album(2), album(3))).toEqual([]);
	// Somebody added one, somebody exchanged one, and nothing is known of the fourth.
	expect(wanted(album(1), album(2, 1, 2), album(3, 9), album(4))).toEqual([2, 3, 4]);
	expect(wanted(...Array.from({ length: 30 }, (_, i) => album(100 + i)))).toHaveLength(18);
});
