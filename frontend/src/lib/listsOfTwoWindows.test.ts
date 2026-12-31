import { expect, mock, test } from 'bun:test';
import { get } from 'svelte/store';

mock.module('$app/environment', () => ({ browser: true, dev: false, building: false }));
const values = new Map<string, string>();
const storageListeners = new Set<(event: { key: string }) => void>();
Object.assign(globalThis, {
	localStorage: { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => void values.set(key, value), removeItem: (key: string) => void values.delete(key) },
	window: { addEventListener: (type: string, listener: (event: { key: string }) => void) => { if (type === 'storage') storageListeners.add(listener); } }
});
const HERE = 'https://a.test';
mock.module('./serverUrl', () => ({ getServerUrl: () => HERE, normalizeServerUrl: (url: string) => url, resolveServerUrl: () => ({ url: HERE }) }));
const at = { block: 0, offset: 0, progress: 0.5 };

// The other window opened at the same time and has saved something since. It is played by what it left in the storage.
const otherWindow = <T>(key: string, add: (now: T) => T) => values.set(key, JSON.stringify(add(JSON.parse(values.get(key) ?? '{}'))));

test('a note from one window stays when the other one scrolls', async () => {
	const reader = await import('./readerLibrary');
	reader.addReaderNote('rdoc-1', 'mine', at);
	const key = 'wabi:reader:library:v1';
	otherWindow<Record<string, { notes: unknown[] }>>(key, (now) => ({ ...now, 'rdoc-1': { ...now['rdoc-1'], notes: [...now['rdoc-1'].notes, { id: 'theirs', text: 'theirs', anchor: at, createdAt: 1 }] } }));
	reader.saveReaderAnchor('rdoc-1', { ...at, progress: 0.9 });
	expect(JSON.parse(values.get(key)!)['rdoc-1'].notes.map((note: { text: string }) => note.text)).toEqual(['mine', 'theirs']);
	expect(get(reader.readerLibrary)['rdoc-1'].notes).toHaveLength(2);
});

test('a note in a PDF and one in a working copy stay too', async () => {
	const reader = await import('./readerLibrary');
	reader.addReaderNote('rimg-1', 'in a PDF', at);
	reader.addReaderNote('wdoc-1', 'in a copy', at);
	const key = 'wabi:reader:library:v1';
	otherWindow<Record<string, unknown>>(key, (now) => ({ ...now, 'rdoc-2': { anchor: at, bookmarks: [], notes: [] } }));
	reader.saveReaderAnchor('rdoc-1', at);
	const kept = JSON.parse(values.get(key)!);
	expect(['rimg-1', 'wdoc-1'].map((document) => kept[document].notes[0].text)).toEqual(['in a PDF', 'in a copy']);
	expect(Object.keys(kept)).toContain('rdoc-2');
});

test('mutes, followed channels, pins and people of two windows are all kept', async () => {
	const { toggleServerMutedChannelId } = await import('./serverSettings');
	const { followChannel } = await import('./following');
	const { togglePersonalPin } = await import('./personalPins');
	const { rememberPeople } = await import('./peopleTracker');
	const person = (id: number) => ({ id: `s${id}`, dbUserId: id, username: `p${id}`, status: 'active' }) as never;
	const kept = (key: string) => JSON.parse(values.get(key)!);
	toggleServerMutedChannelId('one');
	followChannel('one');
	togglePersonalPin('one', 'm1');
	rememberPeople([person(1)]);
	otherWindow<Record<string, unknown>>('wabi.serverSettings', (now) => ({ ...now, 'https://b.test': { mutedChannelIds: ['two'] } }));
	otherWindow<Record<string, unknown>>('wabi.personalPins.byChannel', (now) => ({ ...now, two: ['m2'] }));
	const tracker = Object.keys(kept('wabi.peopleTracker.v1'));
	toggleServerMutedChannelId('three');
	togglePersonalPin('three', 'm3');
	rememberPeople([person(2)]);
	expect(kept('wabi.serverSettings')).toMatchObject({ [HERE]: { mutedChannelIds: ['one', 'three'] }, 'https://b.test': { mutedChannelIds: ['two'] } });
	expect(kept('wabi.personalPins.byChannel')).toEqual({ one: ['m1'], two: ['m2'], three: ['m3'] });
	expect(Object.keys(kept('wabi.peopleTracker.v1'))).toHaveLength(tracker.length + 1);
});

test('two windows count one message once, and its words do not go to the device', async () => {
	const { followedChannelSnapshots, recordFollowedMessageActivity } = await import('./followingSnapshots');
	const heard = (id: string, timestamp: number) => recordFollowedMessageActivity({
		serverUrl: HERE, serverName: null, channel: { id: 'one', name: 'one', type: 'text' } as never,
		message: { id, user: 'olga', text: 'secret words', timestamp, type: 'text' } as never, incrementUnread: true
	});
	heard('m1', 1);
	heard('m1', 1);
	heard('m2', 2);
	const [snapshot] = get(followedChannelSnapshots);
	expect(snapshot.unreadCount).toBe(2);
	// The same answer once more, in the window that asked later, and after somebody has read it all.
	const { markFollowedChannelRead } = await import('./followingSnapshots');
	markFollowedChannelRead(HERE, 'one');
	heard('m1', 1);
	heard('m2', 2);
	expect(get(followedChannelSnapshots)[0]).toMatchObject({ unreadCount: 0, lastMessageId: 'm2' });
	expect(snapshot.previewMessages.map((message) => message.text)).toEqual(['secret words', 'secret words']);
	expect(values.get('wabi.followingSnapshots.v1')).not.toContain('secret words');
});

test('what the full storage did not take stays on the screen when another window saves', async () => {
	const { listOfAllWindows } = await import('./listOfAllWindows');
	const list = listOfAllWindows<Record<string, string>>('full', (stored) => stored as Record<string, string>, {});
	const { setItem } = localStorage;
	const heard = () => { for (const listener of storageListeners) listener({ key: 'full' }); };
	localStorage.setItem = () => { throw new Error('full'); };
	list.update((now) => ({ ...now, mine: 'a note' }));
	localStorage.setItem = setItem;
	otherWindow('full', () => ({ theirs: 'scrolled' }));
	heard();
	expect(get(list)).toEqual({ mine: 'a note' });
	list.update((now) => ({ ...now, more: 'fits again' }));
	otherWindow<Record<string, string>>('full', (now) => ({ ...now, theirs: 'scrolled' }));
	heard();
	expect(get(list)).toEqual({ mine: 'a note', more: 'fits again', theirs: 'scrolled' });
});
