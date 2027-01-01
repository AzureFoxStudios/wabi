import { beforeAll, expect, test } from 'bun:test';
import { get } from 'svelte/store';
import type { Message } from '$lib/socket';
import { initI18n } from '$lib/i18n';
import { readerSelection } from '$lib/readerWorkspace';
import { openPostInReader } from './openPost';

beforeAll(async () => { await initI18n(); });

const message = { id: 'm1', user: 'neighbour', text: '', timestamp: new Date(0) } as unknown as Message;
const opened = (label: string, kind?: string, text = 'About the pond.') => {
	openPostInReader(message, text, { id: 'room', label, kind });
	const page = get(readerSelection)!;
	return [page.title, page.post?.room];
};

test('a message without a title is named after its writer and where it stands', () => {
	expect(opened('#porch', 'text')).toEqual(['Message from neighbour · #porch', '#porch']);
	expect(opened('#Beans', 'group')).toEqual(['Message from neighbour · Beans', 'Beans']);
});

test('a direct chat is not called "DM with" the person who reads it', () => {
	expect(opened('#DM with gardener', 'dm')).toEqual(['Message from neighbour', '']);
});

test('its own title comes first', () => {
	expect(opened('#porch', 'text', '# The pond\n\nIs dry.')).toEqual(['The pond', '#porch']);
});

test('why a message is kept on the device goes along', () => {
	openPostInReader(message, 'About the pond.', { id: 'room', label: '#DM with gardener', kind: 'dm' }, { keepReason: 'encryption-pending' });
	expect(get(readerSelection)).toMatchObject({ remoteMedia: false, post: { kept: 'encryption-pending' } });
	openPostInReader(message, 'About the pond.', { id: 'room', label: '#porch' }, { keepReason: null });
	expect(get(readerSelection)!.post!.kept).toBeUndefined();
	expect(get(readerSelection)!.remoteMedia).toBeUndefined();
});

test('notes and bookmarks of a long direct message are still found', () => {
	openPostInReader(message, 'About the pond.', { id: 'room', label: '#DM with gardener', kind: 'dm' });
	const dm = get(readerSelection)!.docKey;
	openPostInReader(message, 'About the pond.', { id: 'room', label: '#DM with gardener' });
	expect(get(readerSelection)!.docKey).toBe(dm);
});
