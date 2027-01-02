import { afterEach, expect, test } from 'bun:test';
import { get } from 'svelte/store';
import { addMessages, locale } from 'svelte-i18n';
import { clearAuthSession } from './authSession';
import { displayEnhancementSettingsStore } from './displayEnhancements';
import { galleryRef, listedGalleryRef, sharedGalleryRef } from './galleryRef';
import type { GalleryItem } from './galleryStore';
import { getServerUrl } from './serverUrl';
import { coverAgain, coverOfAll, isCovered, isCoveredForAll, uncover } from './spoilers';

const before = get(displayEnhancementSettingsStore);
afterEach(() => displayEnhancementSettingsStore.set(before));

test('a marked picture is covered until this person opens it, and again when it is marked anew', () => {
	const covered = () => [get(isCovered)('a', true), get(isCovered)('b', true), get(isCovered)('c', false)];
	expect(covered()).toEqual([true, true, false]);
	uncover('a');
	expect(covered()).toEqual([false, true, false]);
	coverAgain('a');
	expect(covered()).toEqual([true, true, false]);
	// The sign-in ends, however it does: the next person on this device has opened nothing.
	uncover('a');
	clearAuthSession('https://another.example');
	expect(covered()).toEqual([false, true, false]);
	clearAuthSession(getServerUrl());
	expect(covered()).toEqual([true, true, false]);
});

test('a message is open with the words it had: once its writer changes them it is covered again, and its quotes with it', () => {
	const message = { id: 'm-1', text: 'the lake' };
	const covered = (text: string | null) => get(isCovered)({ ...message, text }, true);
	uncover(coverOfAll(message));
	expect([covered('the lake'), covered('the butler did it'), covered(null)]).toEqual([false, true, true]);
	// Nobody has to open what nobody covered.
	expect(get(isCovered)({ id: 'm-1', text: 'the butler did it' }, false)).toBe(false);
});

test('whoever signs out leaves nothing open for the next person on this page', () => {
	uncover('e');
	expect(get(isCovered)('e', true)).toBe(false);
	clearAuthSession(getServerUrl());
	expect(get(isCovered)('e', true)).toBe(true);
});

test('a spoiler channel and "spoiler all" cover what nobody marked', () => {
	expect(get(isCovered)('d', false, true)).toBe(true);
	displayEnhancementSettingsStore.set({ ...before, spoilerAllMessagesEnabled: true });
	expect(get(isCovered)('d', false)).toBe(true);
	uncover('d');
	expect(get(isCovered)('d', false, true)).toBe(false);
	expect(get(isCoveredForAll)(false, true)).toBe(true); // for the others it still is
	expect(get(isCoveredForAll)(false)).toBe(false); // one's own choice is nobody else's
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
	// Covered by the room or by one's own choice is covered too, and what goes out of here names it by number.
	const sent = sharedGalleryRef(work, 'room', true);
	expect([sent.title, sent.slug, sent.thumbUrl]).toEqual(['Spoiler', work.id, undefined]);
	expect(sharedGalleryRef(work, 'room', false)).toEqual(open);
	// Somebody looked under the cover and passes it on: for the others it is still covered.
	const looked = sharedGalleryRef({ ...work, spoiler: true }, 'room', false);
	expect([looked.title, looked.slug, looked.thumbUrl]).toEqual(['Spoiler', work.id, undefined]);
	// In one's own lists its name stands, and still does not go out.
	const mine = listedGalleryRef(work, 'room', false, true);
	expect([mine.title, mine.sentAs, mine.covered]).toEqual(['The Butler did it.png', 'Spoiler', true]);
	expect(listedGalleryRef(work, 'room', true, false)).toMatchObject({ title: 'Spoiler', sentAs: 'Spoiler', covered: true, thumbUrl: undefined });
	expect(listedGalleryRef(work, 'room', false, false)).toMatchObject({ title: 'The Butler did it.png', sentAs: 'The Butler did it.png', covered: undefined });
	// A photo with a small copy is not loaded whole for a card.
	const photo = { ...work, attachmentMime: 'image/jpeg', attachmentSize: 5_000_000 };
	expect(galleryRef(photo, 'room').thumbUrl).toBe('/uploads/x.png?size=small');
});
