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
mock.module('./mapWorkspace', () => ({ openPreferredMapSurface: async () => {} }));
mock.module('./objectRefRegistry', () => ({ objectRefStore: writable(new Map()) }));
mock.module('./api', () => ({ createChannelApi: async () => null, deleteChannelApi: async () => {} }));
mock.module('./api/channelAccess', () => ({ ensureChannelMembership: async () => {} }));
mock.module('./groupAccess', () => ({ captureGroupAccess: () => () => true, groupMembership: { acceptsContent: (id: string) => id !== 'group-gone' } }));

const events: Array<Record<string, unknown>> = [];
const target = new EventTarget();
target.addEventListener('wabi:navigate', (event) => events.push((event as CustomEvent).detail));
(globalThis as any).window = Object.assign(target, { innerWidth: 1280, matchMedia: undefined });

const { channels, currentChannel } = await import('./channelStore');
const { openChannel } = await import('./channelNavigation');
const { navigateToRef } = await import('./navigateToRef');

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

	test('the sidebar never closes a chat docked on the right', () => {
		expect(source('components/ChannelSidebar.svelte')).not.toContain('layoutStore.closeDM()');
	});

	test('a notification link closes only the middle chat', () => {
		const link = source('pwa/deepLink.ts');
		expect(link).not.toContain('layoutStore.closeDM()');
		expect(link).toContain('openChannel(target.channelId)');
	});

	test('a private or group chat comes in front of Planner, Calls or another workspace too', () => {
		const branch = source('components/MainLayout.svelte').match(/if \(detail\.view === 'dm'[\s\S]*?if \(detail\.view === 'friends'/)?.[0] ?? '';
		expect(branch).toContain("selectWorkspaceView('messages')");
		expect(branch).toContain('layoutStore.openCenterGroupDm(');
		// The member list asks the shell instead of opening a chat behind the workspace.
		expect(source('components/UserListTabImpl.svelte')).not.toContain('layoutStore.openCenterDm(');
	});

	test('the shell closes the middle chat when it is asked for a named channel', () => {
		const handler = source('components/MainLayout.svelte').match(/function handleWabiNavigate[\s\S]*?if \(detail\.view === 'dm'/)?.[0] ?? '';
		expect(handler).toContain('layoutStore.closeCenterDm()');
		// And brings it in front of Calls, Planner or another workspace (tried in a browser).
		expect(handler).toContain("if (detail.stage === 'channel' || detail.channelId) selectWorkspaceView('messages');");
	});
});
