import { describe, expect, mock, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { get } from 'svelte/store';
import { registerSvelteServerPlugin } from '../../../../test/svelteServerPlugin';

registerSvelteServerPlugin();
mock.module('$lib/socketConnection', () => ({ getSocket: () => null, connected: { subscribe: (run: (on: boolean) => void) => (run(true), () => {}) } }));
mock.module('$lib/wabidb', () => ({ getWabiDB: () => null }));
mock.module('$lib/groupAccess', () => ({ groupMembership: { acceptsContent: () => true } }));

const { addMessages } = await import('svelte-i18n');
const { initI18n } = await import('../../i18n');
const en = (await import('../../i18n/locales/en.json')).default;
initI18n();
addMessages('en', en as never);
const { render } = await import('svelte/server');
const { default: LiveDoor } = await import('./LiveDoor.svelte');
const { default: LiveRoomBar } = await import('./LiveRoomBar.svelte');
const { channelMessages, leaveLiveRoom } = await import('../../messageStore');
const { composerNoFiles, rowsWithoutFiles } = await import('../chat/composerPrivacy');

const words = (component: unknown, props: Record<string, unknown>) => render(component as never, { props } as never).body.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
const said = (id: string, more: Record<string, unknown> = {}) => ({ id, user: 'kai', userId: 'user-2', color: '', text: id, timestamp: 1, type: 'text', ...more });

describe('a room set to Live', () => {
	test('its door says what the room is and that nothing is saved', () => {
		expect(words(LiveDoor, { channel: { id: 'r1', name: 'tonight', topic: 'Who cooks?' }, onEnter() {} })).toBe('tonight Who cooks? Be here now. Nothing is saved. Join the room');
		expect(words(LiveRoomBar, { onLeave() {} })).toBe('In the room Leave Room');
	});

	test('behind the door stand the ordinary stream and the ordinary message field', () => {
		const chat = readFileSync(new URL('../Chat.svelte', import.meta.url), 'utf8');
		expect(chat).toMatch(/\{#if atLiveDoor && currentChannelData\}\s*<LiveDoor channel=\{currentChannelData\}/);
		expect(chat).toMatch(/channelUsesChatStream && !atLiveDoor && chatSurface === 'messages' && !\(\$isMobile && \$isInCall[^\n]*\n[^\n]*\n\s*<ChatComposer/);
		// Each room has a door of its own, and only one join is on its way when it opens.
		expect(chat).toContain("$: if (liveVisit && liveVisit.room !== viewChannelId) liveVisit = null;");
		expect(chat).toContain('if (liveVisit) joinChannel(viewChannelId);');
	});

	test('going out lets go of what was said there, but not of words that never left', () => {
		channelMessages.set({ r1: [said('live_1'), said('optimistic:2', { deliveryState: 'failed' })], r2: [said('live_9')], r3: [said('m1')] } as never);
		leaveLiveRoom('r1');
		leaveLiveRoom('r2');
		leaveLiveRoom('nowhere');
		expect(Object.fromEntries(Object.entries(get(channelMessages)).map(([room, rows]) => [room, rows.map((row) => row.id)]))).toEqual({ r1: ['optimistic:2'], r3: ['m1'] });
	});

	test('only words go into it: the server would keep a file', () => {
		const member = { highestRole: 'member', isRegistered: true };
		for (const kind of ['text', 'announcement']) expect(composerNoFiles(member, kind, 'live')).toBe('chat_composer.live_no_files');
		for (const time of [undefined, null, '24h']) expect(composerNoFiles(member, 'text', time)).toBeNull();
		// A private chat has a time of its own and never a door.
		for (const kind of ['dm', 'group']) expect(composerNoFiles(member, kind, 'live')).toBeNull();
		const rows = [{ id: 'gallery' }, { id: 'file' }, { id: 'photo' }, { id: 'audio' }, { id: 'emoji' }, { id: 'payment-sep', type: 'separator' }, { id: 'payment' }];
		expect(rowsWithoutFiles(rows).map((row) => row.id)).toEqual(['emoji', 'payment-sep', 'payment']);
		expect(rowsWithoutFiles(rows.filter((row) => row.id !== 'emoji')).map((row) => row.id)).toEqual(['payment']);
		expect(rowsWithoutFiles(rows.slice(0, 4))).toEqual([]);
	});

	test('a guest is offered no files anywhere: the server takes none', () => {
		for (const time of ['24h', 'live']) expect(composerNoFiles({ highestRole: 'guest' }, 'text', time)).toBe('chat_composer.guest_no_files');
		// Nobody known yet is not a guest.
		expect(composerNoFiles(null, 'text', '24h')).toBeNull();
	});

	test('every way a file comes into the message field asks first', () => {
		const field = readFileSync(new URL('../chat/ChatComposer.svelte', import.meta.url), 'utf8');
		expect(field).toContain('if (postingBlocked || refusesFiles()) return; const prepared');
		expect(field).toContain('shared.files.length > 0 && refusesFiles() ? []');
		expect(field).toContain('!operationCurrent() || refusesFiles()) return;');
		expect(field).toContain('items={attachRows}');
	});
});
