import { afterEach, expect, test } from 'bun:test';
import { get } from 'svelte/store';
import { addMessages, locale } from 'svelte-i18n';
import { displayEnhancementSettingsStore } from './displayEnhancements';
import { galleryRef } from './galleryRef';
import type { GalleryItem } from './galleryStore';
import { coverAgain, isCovered, uncover } from './spoilers';

const before = get(displayEnhancementSettingsStore);
afterEach(() => displayEnhancementSettingsStore.set(before));

test('a marked picture is covered until this person opens it, and again when it is marked anew', () => {
	const covered = () => [get(isCovered)('a', true), get(isCovered)('b', true), get(isCovered)('c', false)];
	expect(covered()).toEqual([true, true, false]);
	uncover('a');
	expect(covered()).toEqual([false, true, false]);
	coverAgain('a');
	expect(covered()).toEqual([true, true, false]);
});

test('a spoiler channel and "spoiler all" cover what nobody marked', () => {
	expect(get(isCovered)('d', false, true)).toBe(true);
	displayEnhancementSettingsStore.set({ ...before, spoilerAllMessagesEnabled: true });
	expect(get(isCovered)('d', false)).toBe(true);
	uncover('d');
	expect(get(isCovered)('d', false, true)).toBe(false);
});

test('a card or a link to a spoiler carries neither its name nor its picture, and still finds it', () => {
	addMessages('en', { gallery: { spoiler: 'Spoiler' } });
	locale.set('en');
	const work = { id: 'album-1-item-1', attachmentName: 'The Butler did it.png', attachmentUrl: '/uploads/x.png', uploadedAt: 5, creator: { username: 'Kai' }, spoiler: false } as GalleryItem;
	const open = galleryRef(work, 'room'), hidden = galleryRef({ ...work, spoiler: true }, 'room');
	expect(open).toMatchObject({ title: 'The Butler did it.png', thumbUrl: '/uploads/x.png' });
	expect(hidden.thumbUrl).toBeUndefined();
	expect(hidden.title).toBe('Spoiler');
	expect([hidden.id, hidden.slug, hidden.subtitle]).toEqual([open.id, open.slug, 'Kai']);
});
