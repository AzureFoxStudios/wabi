import { afterEach, describe, expect, mock, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { get, writable } from 'svelte/store';

const fakeSocket = { on() {}, off() {}, emit() {} };
mock.module('./socketConnection', () => ({ socket: writable<any>(fakeSocket), connected: writable(true), getSocket: () => null }));
mock.module('$lib/wabidb', () => ({ getWabiDB: () => null }));
// The two places a private chat can be: the middle and the right panel.
const states = { centerDmChannelId: writable<string | null>(null), selectedDmChannelId: writable<string | null>(null) };
const layoutStore = {
	...states,
	openCenterDm: (id: string) => states.centerDmChannelId.set(id),
	openDM: (id: string) => states.selectedDmChannelId.set(id),
	closeCenterDm: () => states.centerDmChannelId.set(null),
	closeDM: () => { states.centerDmChannelId.set(null); states.selectedDmChannelId.set(null); }
};
const isMobile = writable(false);
mock.module('./layoutStoreStates', () => ({ ...states, isMobile }));
mock.module('./layoutStore', () => ({ layoutStore }));
const spots: unknown[] = [];
mock.module('./mapWorkspace', () => ({ openPreferredMapSurface: async () => {}, openMapSpot: (spot: unknown) => { spots.push(spot); } }));
mock.module('./objectRefRegistry', () => ({ objectRefStore: writable(new Map()) }));
mock.module('./api', () => ({ createChannelApi: async () => null, deleteChannelApi: async () => {} }));
mock.module('./api/channelAccess', () => ({ ensureChannelMembership: async () => {} }));
mock.module('./groupAccess', () => ({ captureGroupAccess: () => () => true, groupMembership: { acceptsContent: (id: string) => id !== 'group-gone' } }));

/** What the server says about a work's album, and what reading every gallery would find. */
let roomOfAlbum: () => Promise<string | null> = async () => null;
let listedIn: string | undefined;
let galleriesRead = 0;
let untilListed: Promise<void> | undefined;
mock.module('./galleryRef', () => ({ findWorkRoom: () => roomOfAlbum() }));
mock.module('./referenceSources', () => ({ findReferenceRoom: async () => { galleriesRead += 1; await untilListed; return listedIn; } }));
const said: string[] = [];
const servers = await import('./serverUrl');
const toasts = await import('./toast');
mock.module('./toast', () => ({ ...toasts, toast: (words: string) => void said.push(words) }));
const activeWorkspaceView = writable('chat');
mock.module('./workspaceNavigationState', () => ({ activeWorkspaceView }));
mock.module('./serverUrl', () => ({ ...servers, getServerUrl: () => 'https://wabi.test' }));
const texts = await import('./i18n');
mock.module('./i18n', () => ({ ...texts, _: writable((key: string) => key) }));

const events: Array<Record<string, unknown>> = [];
const target = new EventTarget();
target.addEventListener('wabi:navigate', (event) => events.push((event as CustomEvent).detail));
(globalThis as any).window = Object.assign(target, { innerWidth: 1280, matchMedia: undefined });

const { channels, currentChannel } = await import('./channelStore');
const { openChannel } = await import('./channelNavigation');
const { navigateToRef } = await import('./navigateToRef');
const { nextLink } = await import('./linkTurn');
const { peekPendingNav, clearPendingNav } = await import('./pendingNav');

const ROOMS = [
	{ id: 'ch_1', name: 'general', createdAt: 0, type: 'text' },
	{ id: 'ch_2', name: 'plans', createdAt: 0, type: 'text' },
	{ id: 'dm-1', name: 'ana', createdAt: 0, type: 'dm' }
];
function startInMiddleChat(): void {
	channels.set(ROOMS as any);
	currentChannel.set('ch_1');
	layoutStore.openCenterDm('dm-1');
	events.length = 0;
}
afterEach(() => layoutStore.closeDM());

describe('opening a channel while a private chat is in the middle', () => {
	test('the middle leaves the private chat for the channel', () => {
		startInMiddleChat();
		openChannel('ch_2');
		expect(get(currentChannel)).toBe('ch_2');
		expect(get(layoutStore.centerDmChannelId)).toBeNull();
		// The shell's own DM view (the conversation list) gives way too.
		expect(events).toEqual([{ view: 'chat', stage: 'channel', preserveRightPanel: true }]);
	});

	test('choosing the channel already marked in the sidebar still closes the middle chat', () => {
		startInMiddleChat();
		openChannel('ch_1');
		expect(get(layoutStore.centerDmChannelId)).toBeNull();
		expect(events).toHaveLength(1);
	});

	test('a private chat docked on the right stays open', () => {
		startInMiddleChat();
		layoutStore.openDM('dm-1');
		openChannel('ch_2');
		expect(get(layoutStore.centerDmChannelId)).toBeNull();
		expect(get(layoutStore.selectedDmChannelId)).toBe('dm-1');
	});

	test('on a phone the panel over the stage gives way', () => {
		startInMiddleChat();
		isMobile.set(true);
		openChannel('ch_2');
		isMobile.set(false);
		expect(events).toEqual([{ view: 'chat', stage: 'channel', preserveRightPanel: false }]);
	});

	test('a channel link inside the chat has the same outcome', async () => {
		startInMiddleChat();
		await navigateToRef({ kind: 'channel', channelId: 'plans' });
		expect(get(currentChannel)).toBe('ch_2');
		expect(get(layoutStore.centerDmChannelId)).toBeNull();
		expect(events).toHaveLength(1);
	});

	test('a link to a spot goes to the map and leaves the room alone', async () => {
		startInMiddleChat();
		const spot = { latitude: 13.7, longitude: 100.5, zoom: 17, name: 'Noodles' };
		await navigateToRef({ kind: 'spot', spot });
		expect(spots).toEqual([spot]);
		expect(get(currentChannel)).toBe('ch_1');
	});

	test('a link to a private chat opens it as a chat, not as a channel', () => {
		startInMiddleChat();
		openChannel('dm-1');
		expect(get(currentChannel)).toBe('ch_1');
		expect(events).toEqual([{ view: 'dm', channelId: 'dm-1', preserveRightPanel: true }]);
	});

	test('a group this person was removed from changes nothing', () => {
		startInMiddleChat();
		openChannel('group-gone');
		expect(get(layoutStore.centerDmChannelId)).toBe('dm-1');
		expect(events).toEqual([]);
	});
});

describe('every way to a channel uses the shared path', () => {
	const source = (path: string) => readFileSync(join(import.meta.dir, path), 'utf8');
	for (const path of ['components/ChannelSidebar.svelte', 'components/JumpPalette.svelte', 'components/ReceptionBoard.svelte', 'components/FollowingFeed.svelte', 'components/ModeTabsDrawer.svelte', 'components/modeTabsDrawerState.ts', 'workspaces/ArtifactHandoff.svelte', 'navigateToRef.ts']) {
		test(path, () => {
			expect(source(path)).toContain('openChannel');
			expect(source(path)).not.toContain('switchChannel(');
		});
	}
});

describe('a link to a work that does not say its room', () => {
	const work = 'album-9-item-4';
	function start(room: () => Promise<string | null>, listed?: string): void {
		startInMiddleChat();
		clearPendingNav();
		roomOfAlbum = room;
		listedIn = listed;
		galleriesRead = said.length = 0;
	}

	test('is found with one question about its album', async () => {
		start(async () => 'ch_2');
		await navigateToRef({ kind: 'gallery_work', workId: work });
		expect(get(currentChannel)).toBe('ch_2');
		expect(peekPendingNav()).toEqual({ kind: 'gallery_work', workId: work, channelId: 'ch_2' });
		expect(galleriesRead).toBe(0);
	});

	test('an album this account cannot see is said, and no gallery is read for it', async () => {
		start(async () => null, 'ch_2');
		await navigateToRef({ kind: 'gallery_work', workId: work });
		expect([get(currentChannel), galleriesRead, said]).toEqual(['ch_1', 0, ['messages.jump.no_room']]);
		expect(peekPendingNav()).toBeNull();
	});

	test('a number without an album is looked for the long way', async () => {
		start(async () => null, 'ch_2');
		await navigateToRef({ kind: 'gallery_work', workId: 'old-4' });
		expect([get(currentChannel), galleriesRead, said]).toEqual(['ch_2', 1, []]);
	});

	test('without an answer it says so, and does not read every gallery over that line', async () => {
		start(async () => { throw new TypeError('Failed to fetch'); }, 'ch_2');
		await navigateToRef({ kind: 'gallery_work', workId: work });
		expect([get(currentChannel), galleriesRead, said]).toEqual(['ch_1', 0, ['messages.jump.work_failed']]);
	});

	test('a link pressed anywhere else meanwhile counts as the last one too', async () => {
		let answer!: (room: string) => void;
		start(() => new Promise((resolve) => { answer = resolve; }));
		const going = navigateToRef({ kind: 'gallery_work', workId: work });
		await soon();
		nextLink();
		answer('ch_2');
		await going;
		expect([get(currentChannel), peekPendingNav(), said]).toEqual(['ch_1', null, []]);
	});

	test('a post or a wiki page that is still looked for gives way to a newer link too', async () => {
		for (const ref of [{ kind: 'forum_post', postId: 'p1' }, { kind: 'wiki_page', pageId: 'w1' }] as const) {
			let found!: () => void;
			start(async () => null, 'ch_2');
			untilListed = new Promise((resolve) => { found = resolve; });
			const going = navigateToRef(ref);
			await soon();
			nextLink();
			found();
			await going;
			untilListed = undefined;
			expect([get(currentChannel), peekPendingNav()]).toEqual(['ch_1', null]);
		}
	});

	const soon = () => new Promise((resolve) => setTimeout(resolve, 20));
	for (const [where, go] of [
		['another room', () => currentChannel.set('ch_3')],
		['a private chat', () => layoutStore.openCenterDm('dm-2')],
		['a workspace', () => activeWorkspaceView.set('planner')]
	] as const) test(`whoever opened ${where} meanwhile stays there`, async () => {
		let answer!: (room: string) => void;
		activeWorkspaceView.set('chat');
		start(() => new Promise((resolve) => { answer = resolve; }));
		const going = navigateToRef({ kind: 'gallery_work', workId: work });
		await soon();
		go();
		answer('ch_2');
		await going;
		expect([get(currentChannel) === 'ch_2', peekPendingNav(), said, events]).toEqual([false, null, [], []]);
	});

	test('of two links the last one counts', async () => {
		const answers: Array<(room: string) => void> = [];
		start(() => new Promise((resolve) => { answers.push(resolve); }));
		const first = navigateToRef({ kind: 'gallery_work', workId: work });
		await soon();
		const second = navigateToRef({ kind: 'gallery_work', workId: 'album-9-item-5' });
		await soon();
		answers[0]('ch_1'); await first;
		expect(peekPendingNav()).toBeNull();
		answers[1]('ch_2'); await second;
		expect([get(currentChannel), peekPendingNav()]).toEqual(['ch_2', { kind: 'gallery_work', workId: 'album-9-item-5', channelId: 'ch_2' }]);
	});
});
