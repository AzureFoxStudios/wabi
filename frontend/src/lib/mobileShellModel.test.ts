import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
	formatMobileUnreadBadge,
	mobileNavDestination,
	mobileNavItems,
	nextMobileBackSurface,
	reconcileMobileSurfaceStack,
	shouldRenderMobileNavigation,
	sidebarFlowWidth,
	sumUnreadCommunityCount,
	sumUnreadConversationCount,
	type MobileNavPlace,
	type MobileSurfaceState
} from './mobileShellModel';

const closed: MobileSurfaceState = {
	workspaceOpen: false,
	conversationOpen: false,
	youOpen: false,
	discordOpen: false,
	discordPageOpen: false,
	browseOpen: false,
	rightOverlayOpen: false,
	serverSwitcherOpen: false,
	settingsOpen: false
};

const inChat: MobileNavPlace = {
	channelsOpen: false,
	youOpen: false,
	settingsOpen: false,
	activeView: 'chat',
	workspaceView: 'messages',
	conversationOpen: false
};

const LABELS = { chat: 'Chat', channels: 'Channels', dms: 'DMs', activity: 'Activity', you: 'You' };
const NO_COUNTS = { channelsUnread: 0, dmsUnread: 0, friendRequests: 0, activity: 0 };

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

/** Remove every match of one pattern, repeating until the text stops changing (one pattern per loop). */
function stripAll(text: string, pattern: RegExp): string {
	let previous = '';
	let current = text;
	while (current !== previous) {
		previous = current;
		current = current.replace(pattern, '');
	}
	return current;
}
const stripCssComments = (css: string) => stripAll(css, /\/\*[\s\S]*?\*\//);

/** [selector, body] for every innermost rule of a stylesheet (comments already removed). */
function rules(css: string): Array<[string, string]> {
	return [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((match) => [match[1].trim(), match[2]]);
}

describe('mobile shell model', () => {
	test('counts only DM and group unread messages', () => {
		const channels = [
			{ id: 'dm-1', type: 'dm' },
			{ id: 'group-1', type: 'group' },
			{ id: 'general', type: 'text' }
		] as any;
		expect(sumUnreadConversationCount({ 'dm-1': 3, 'group-1': 2, general: 9 }, channels)).toBe(5);
	});

	test('the Channels count is the community channels only, so no message counts twice', () => {
		const channels = [
			{ id: 'dm-1', type: 'dm' },
			{ id: 'general', type: 'text' },
			{ id: 'guide', type: 'wiki' },
			{ id: 'lounge', type: 'voice' }
		] as any;
		const counts = { 'dm-1': 2, general: 3, guide: 1, lounge: 0, unknown: 7 };
		expect(sumUnreadCommunityCount(counts, channels)).toBe(4);
		expect(sumUnreadConversationCount(counts, channels)).toBe(2);
		expect(sumUnreadCommunityCount(null, channels)).toBe(0);
	});

	test('ignores invalid unread values', () => {
		const channels = [{ id: 'dm-1', type: 'dm' }] as any;
		expect(sumUnreadConversationCount({ 'dm-1': -4, other: Number.NaN }, channels)).toBe(0);
	});

	test('formats bounded unread badges', () => {
		expect(formatMobileUnreadBadge(0)).toBe('');
		expect(formatMobileUnreadBadge(8)).toBe('8');
		expect(formatMobileUnreadBadge(100)).toBe('99+');
	});

	test('keeps root navigation present in a call; only the keyboard takes it away', () => {
		expect(shouldRenderMobileNavigation({ isMobile: true })).toBe(true);
		expect(shouldRenderMobileNavigation({ isMobile: true, keyboardOpen: true })).toBe(false);
		expect(shouldRenderMobileNavigation({ isMobile: false })).toBe(false);
	});
});

describe('root navigation: five truthful destinations (§8.12)', () => {
	test('Chat · Channels · DMs · Activity · You, in that order; Friends lives in DMs', () => {
		const items = mobileNavItems('chat', NO_COUNTS, LABELS);
		expect(items.map((item) => item.label)).toEqual(['Chat', 'Channels', 'DMs', 'Activity', 'You']);
		expect(items.map((item) => item.icon)).toEqual(['chat', 'hash', 'dm', 'bell', null]);
		expect(items.filter((item) => item.current).map((item) => item.id)).toEqual(['chat']);
	});

	test('Chat stays active while any channel workspace is in center stage', () => {
		for (const workspaceView of ['messages', 'voice', 'files', 'whiteboard', 'lore', 'documents', 'sheets', 'present']) {
			expect(mobileNavDestination({ ...inChat, workspaceView }), workspaceView).toBe('chat');
		}
		// Calls over a DM: the stage shows Calls, so Chat (not DMs) is current.
		expect(mobileNavDestination({ ...inChat, activeView: 'dm', workspaceView: 'voice' })).toBe('chat');
	});

	test('the nav marks what is on screen, not the last tap', () => {
		expect(mobileNavDestination({ ...inChat, workspaceView: 'notifications' })).toBe('activity');
		expect(mobileNavDestination({ ...inChat, activeView: 'dm' })).toBe('dms');
		expect(mobileNavDestination({ ...inChat, conversationOpen: true })).toBe('dms');
		// An open drawer or the You page covers the stage.
		expect(mobileNavDestination({ ...inChat, activeView: 'dm', channelsOpen: true })).toBe('channels');
		expect(mobileNavDestination({ ...inChat, workspaceView: 'notifications', youOpen: true })).toBe('you');
		expect(mobileNavDestination({ ...inChat, settingsOpen: true })).toBe('you');
		// Server home (from the drawer's community block) and the following feed are not nav places.
		expect(mobileNavDestination({ ...inChat, activeView: 'server', workspaceView: 'voice' })).toBeNull();
		expect(mobileNavDestination({ ...inChat, activeView: 'following' })).toBeNull();
	});

	test('badges: Channels unread, DMs unread plus friend requests, Activity; counts in the names', () => {
		const items = mobileNavItems('chat', { channelsUnread: 3, dmsUnread: 2, friendRequests: 1, activity: 2 }, LABELS);
		const byId = Object.fromEntries(items.map((item) => [item.id, item]));
		expect(byId.chat.badge).toBe('');
		expect(byId.channels.badge).toBe('3');
		expect(byId.dms.badge).toBe('');
		expect(byId.dms.ariaLabel).toBe('DMs, 2 unread, 1 friend request');
		expect(byId.activity.badge).toBe('2');
		expect(byId.you.badge).toBe('');
		expect(byId.channels.ariaLabel).toBe('Channels, 3 unread');
		expect(byId.dms.ariaLabel).toBe('DMs, 2 unread, 1 friend request');
		expect(byId.activity.ariaLabel).toBe('Activity, 2 need you');
		const quiet = mobileNavItems(null, NO_COUNTS, { ...LABELS, youDetail: 'Away' });
		expect(quiet.map((item) => item.ariaLabel)).toEqual(['Chat', 'Channels', 'DMs', 'Activity', 'You, Away']);
		expect(quiet.some((item) => item.current)).toBe(false);
		expect(mobileNavItems('dms', { ...NO_COUNTS, friendRequests: 120 }, LABELS)[2].badge).toBe('');
	});

	test('a locale can word the counts', () => {
		const items = mobileNavItems('activity', { ...NO_COUNTS, activity: 1, channelsUnread: 4 }, {
			...LABELS,
			unread: (count) => `${count} sin leer`,
			activityNeedsYou: (count) => `Actividad: ${count}`
		});
		expect(items[1].ariaLabel).toBe('Channels, 4 sin leer');
		expect(items[3].ariaLabel).toBe('Actividad: 1');
		expect(items[3].current).toBe(true);
	});
});

describe('Back follows the surfaces opened over the root', () => {
	test('Back follows actual opening order instead of fixed flag priority', () => {
		let stack = reconcileMobileSurfaceStack([], { ...closed, workspaceOpen: true });
		stack = reconcileMobileSurfaceStack(stack, { ...closed, workspaceOpen: true, settingsOpen: true });
		stack = reconcileMobileSurfaceStack(stack, {
			...closed,
			workspaceOpen: true,
			settingsOpen: true,
			serverSwitcherOpen: true
		});
		expect(stack).toEqual(['workspace', 'settings', 'server-switcher']);
		expect(nextMobileBackSurface(stack)).toBe('server-switcher');
	});

	test('discovers surfaces opened outside the root nav without losing existing order', () => {
		let stack = reconcileMobileSurfaceStack([], { ...closed, conversationOpen: true });
		stack = reconcileMobileSurfaceStack(stack, {
			...closed,
			conversationOpen: true,
			rightOverlayOpen: true
		});
		expect(stack).toEqual(['conversation', 'overlay']);
		expect(nextMobileBackSurface(stack)).toBe('overlay');
	});

	test('closing a surface removes it without disturbing older surfaces', () => {
		const stack = reconcileMobileSurfaceStack(
			['workspace', 'settings', 'server-switcher'],
			{ ...closed, workspaceOpen: true, serverSwitcherOpen: true }
		);
		expect(stack).toEqual(['workspace', 'server-switcher']);
		expect(nextMobileBackSurface(stack)).toBe('server-switcher');
	});

	test('full-screen workspaces participate in Back before the root destination', () => {
		const stack = reconcileMobileSurfaceStack([], { ...closed, workspaceOpen: true });
		expect(nextMobileBackSurface(stack)).toBe('workspace');
		expect(nextMobileBackSurface([])).toBe('root');
	});

	test('the You page is a surface: Back closes Settings first, then You', () => {
		let stack = reconcileMobileSurfaceStack([], { ...closed, youOpen: true });
		expect(stack).toEqual(['you']);
		stack = reconcileMobileSurfaceStack(stack, { ...closed, youOpen: true, settingsOpen: true });
		expect(nextMobileBackSurface(stack)).toBe('settings');
		stack = reconcileMobileSurfaceStack(stack, { ...closed, youOpen: true });
		expect(nextMobileBackSurface(stack)).toBe('you');
		expect(reconcileMobileSurfaceStack(stack, closed)).toEqual([]);
	});

	test('Discord opened from You: Back returns to You', () => {
		let stack = reconcileMobileSurfaceStack([], { ...closed, youOpen: true });
		stack = reconcileMobileSurfaceStack(stack, { ...closed, youOpen: true, discordOpen: true });
		expect(nextMobileBackSurface(stack)).toBe('discord');
		const server = reconcileMobileSurfaceStack(stack, { ...closed, youOpen: true, discordOpen: true, discordPageOpen: true });
		expect(nextMobileBackSurface(server)).toBe('discord-page');
		expect(reconcileMobileSurfaceStack(server, { ...closed, youOpen: true, discordOpen: true })).toEqual(stack);
		expect(reconcileMobileSurfaceStack(stack, { ...closed, youOpen: true })).toEqual(['you']);
	});
});

describe('tablet bands (§8.13)', () => {
	test('769–1023px: the column rests on the 60px rail; the stored width is untouched', () => {
		expect(sidebarFlowWidth(280, true)).toBe(60);
		expect(sidebarFlowWidth(140, true)).toBe(60);
		// A sidebar the person closed stays closed.
		expect(sidebarFlowWidth(0, true)).toBe(0);
		// Outside the band the stored width decides.
		expect(sidebarFlowWidth(280, false)).toBe(280);
		expect(sidebarFlowWidth(-4, false)).toBe(0);
		expect(sidebarFlowWidth(Number.NaN, true)).toBe(0);
	});
});

describe('the phone shell stylesheets (§8.12, mobile#3, #7, #18)', () => {
	const skin = stripCssComments(read('../styles/surfaces/mobile.css'));
	const compact = stripCssComments(read('../styles/components/sidebar-compact.css'));
	const platform = stripCssComments(read('../styles/mobile.css'));

	test('roles only: no raw colors, legacy tokens, glass, gradients, glows or !important', () => {
		for (const [name, css] of [['surfaces/mobile.css', skin], ['sidebar-compact.css', compact]] as const) {
			expect(css.match(/#[0-9a-fA-F]{3,8}\b/g) ?? [], name).toEqual([]);
			expect(css.match(/\brgba?\(/g) ?? [], name).toEqual([]);
			expect(css.match(/var\(--(?:surface|text|accent-primary|border|color)-[\w-]*/g) ?? [], name).toEqual([]);
			expect(css, name).not.toMatch(/(?:linear|radial)-gradient\(/);
			expect(css, name).not.toMatch(/blur\(/);
			expect(css, name).not.toMatch(/drop-shadow/);
			expect(css, name).not.toContain('!important');
			expect(css, name).not.toMatch(/transition\s*:\s*all\b/);
			expect(css, name).not.toMatch(/\binfinite\b/);
		}
	});

	test('no global button or input hammers (scoped rules only)', () => {
		for (const [name, css] of [['surfaces/mobile.css', skin], ['mobile.css', platform]] as const) {
			for (const [selector] of rules(css)) {
				for (const part of selector.split(',').map((piece) => piece.trim())) {
					expect(/^(?:button|\[role="button"\])(?::[\w-]+)?$/.test(part), `${name}: ${part}`).toBe(false);
				}
			}
		}
	});
});
