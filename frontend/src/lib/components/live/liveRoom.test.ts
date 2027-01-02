import { describe, expect, mock, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { registerSvelteServerPlugin } from '../../../../test/svelteServerPlugin';

registerSvelteServerPlugin();

const { addMessages } = await import('svelte-i18n');
const { initI18n } = await import('../../i18n');
const en = (await import('../../i18n/locales/en.json')).default;
initI18n();
addMessages('en', en as never);
const { render } = await import('svelte/server');
const { default: LiveDoor } = await import('./LiveDoor.svelte');
const { default: LiveRoomBar } = await import('./LiveRoomBar.svelte');
const { composerNoFiles, composerRetention, rowsWithoutFiles } = await import('../chat/composerPrivacy');
const { liveRenderWindow, setLiveRenderWindow } = await import('../../liveRenderWindow');

const words = (component: unknown, props: Record<string, unknown>) => render(component as never, { props } as never).body.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();

describe('a room set to Live', () => {
	test('its door says what the room is and that nothing is saved', () => {
		expect(words(LiveDoor, { channel: { id: 'r1', name: 'tonight', topic: 'Who cooks?' }, onEnter() {} })).toBe('tonight Who cooks? Be here now. Nothing is saved. Join the room');
		expect(words(LiveRoomBar, { onLeave() {} })).toBe('In the room Leave Room');
	});

	test('behind the door stand the ordinary stream and the ordinary message field', () => {
		const chat = readFileSync(new URL('../Chat.svelte', import.meta.url), 'utf8');
		expect(chat).toMatch(/\{#if atLiveDoor && currentChannelData\}\s*<LiveDoor channel=\{currentChannelData\}/);
		expect(chat).toMatch(/channelUsesChatStream && !atLiveDoor && chatSurface === 'messages'\}\n[^\n]*\n\s*<ChatComposer/);
		// A visit ends with its view: another room, another page, a closed panel.
		expect(chat).toContain("$: if (insideOf && insideOf !== viewChannelId) { goOutOf(insideOf); insideOf = ''; }");
		expect(chat).toContain('onDestroy(() => { if (insideOf) goOutOf(insideOf); });');
		// Nothing is kept there, so the stream does not ask the server how long.
		const list = readFileSync(new URL('../MessageList.svelte', import.meta.url), 'utf8');
		expect(list.match(/void refreshRetentionEpochs\(/g)).toHaveLength(1);
		expect(list).toContain('if (!isLiveRoom(activeMessageChannel)) void refreshRetentionEpochs(');
		// Words typed into the search of another room must not hide what is said here.
		expect(chat).toContain("$: searchInput = companion || isLiveChannel ? '' : $chatSearch.query;");
	});

	test('its whiteboard opens at the door too: the server only takes members', () => {
		const board = readFileSync(new URL('../WhiteboardTab.svelte', import.meta.url), 'utf8');
		expect(board).toMatch(/void enterForBoard\(nextChannelId\);\s*syncSession = createSyncSession\(nextChannelId,/);
		expect(board).toContain('await enterForBoard(channelId); tryBoardAgain(boardId);');
	});

	test('the peek and the glance show its promise, not what is said inside', () => {
		const sidebar = readFileSync(new URL('../ChannelSidebar.svelte', import.meta.url), 'utf8');
		expect(sidebar).toMatch(/\{#if glimpseLive\}\s*<p class="channel-glimpse-empty">\{\$_\('live\.promise'\)\}<\/p>/);
		const glance = readFileSync(new URL('../GlanceHost.svelte', import.meta.url), 'utf8');
		expect(glance).toMatch(/\} else if \(live\) \{\s*return;\s*\} else if \(kind === 'text'\) \{\s*historyKey = reader\.read\(id\);\s*void joinChannel\(id\);/);
	});

	test('under the message field it says how long words stay, also in a side panel beside another room', () => {
		const middle = { channelId: 'hall', retention: '24h' };
		expect(composerRetention(undefined, middle, 'tonight', { room: { autoDeleteAfter: 'live' } })).toBe('live');
		expect(composerRetention(undefined, null, 'tonight', { room: { autoDeleteAfter: 'live' } })).toBe('live');
		expect(composerRetention(undefined, null, 'hall', { room: { autoDeleteAfter: null } })).toBe('forever');
		// The row hears of a change at once. An older server leaves it empty: then the masthead knows, and nobody guesses.
		expect(composerRetention(undefined, middle, 'hall', { room: { autoDeleteAfter: '7d' } })).toBe('7d');
		expect(composerRetention(undefined, middle, 'hall', { room: {} })).toBe('24h');
		expect(composerRetention(undefined, null, 'hall', { room: {} })).toBeNull();
		expect(composerRetention(undefined, null, 'dm-1', { mastheadSaysIt: true, room: { autoDeleteAfter: '7d' } })).toBeNull();
	});

	test('it draws as many messages as a room holds here, and never fewer than a screen', () => {
		const kept = new Map<string, string>();
		const before = globalThis.localStorage;
		Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => { kept.set(key, value); } } });
		try {
			expect(liveRenderWindow()).toBe(250);
			for (const [chosen, drawn] of [[100, 100], [5000, 300], [1, 50], [NaN, 250]]) {
				setLiveRenderWindow(chosen);
				expect(liveRenderWindow()).toBe(drawn);
			}
		} finally { Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: before }); }
	});

	test('only words go into it: the server would keep a file', () => {
		const member = { highestRole: 'member', isRegistered: true };
		for (const kind of ['text', 'announcement']) expect(composerNoFiles(member, kind, 'live')).toBe('chat_composer.live_no_files');
		for (const time of [undefined, null, '24h']) expect(composerNoFiles(member, 'text', time)).toBeNull();
		// A private chat has a time of its own and never a door.
		for (const kind of ['dm', 'group']) expect(composerNoFiles(member, kind, 'live')).toBeNull();
		const rows = [{ id: 'gallery' }, { id: 'file' }, { id: 'straight' }, { id: 'photo' }, { id: 'audio' }, { id: 'emoji' }, { id: 'payment-sep', type: 'separator' }, { id: 'payment' }];
		expect(rowsWithoutFiles(rows).map((row) => row.id)).toEqual(['emoji', 'payment-sep', 'payment']);
		expect(rowsWithoutFiles(rows.filter((row) => row.id !== 'emoji')).map((row) => row.id)).toEqual(['payment']);
		expect(rowsWithoutFiles(rows.slice(0, 5))).toEqual([]);
	});

	test('a guest is offered no files anywhere: the server takes none', () => {
		for (const time of ['24h', 'live']) expect(composerNoFiles({ highestRole: 'guest' }, 'text', time)).toBe('chat_composer.guest_no_files');
		// Nobody known yet is not a guest.
		expect(composerNoFiles(null, 'text', '24h')).toBeNull();
	});

	test('every way a file comes into the message field asks first', () => {
		const field = readFileSync(new URL('../chat/ChatComposer.svelte', import.meta.url), 'utf8');
		expect(field).toContain('if (postingBlocked || refusesFiles()) return; const prepared');
		// A photo from another app is handed back, not thrown away.
		expect(field).toContain('if (shared.files.length > 0 && refusesFiles()) { shared.back(); return; }');
		// The card of an album opens a file picker of its own.
		const list = readFileSync(new URL('../MessageList.svelte', import.meta.url), 'utf8');
		expect(list.match(/if \(blockedForServerReadable\('album', message\)\) return;\s*if \(noFilesFromHere\(\)\) return;/g)).toHaveLength(2);
		expect(field).toContain('!operationCurrent() || refusesFiles()) return;');
		expect(field).toContain('items={attachRows}');
	});
});
