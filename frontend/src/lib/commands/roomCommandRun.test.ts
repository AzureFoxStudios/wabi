import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { addMessages } from 'svelte-i18n';
import { get, writable } from 'svelte/store';
import { initI18n } from '$lib/i18n';
import en from '../i18n/locales/en.json';

initI18n();
addMessages('en', en);

// Every place a command can lead to, watched. What opens there has tests of its own.
let calls: string[] = [];
const called = (name: string) => (...args: unknown[]) => { calls.push([name, ...args.map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg)))].join(' ')); };
const stage = writable<{ channelId: string; searchable: boolean } | null>(null);
const search = writable({ query: '', expanded: false });
const me = writable<Record<string, unknown> | null>(null);
const signOut = writable<(() => void) | null>(null);
const showView = writable<((view: string) => void) | null>(null);
const phone = writable(false);
let ownWindow = false, sure = true, placeFound = true;
let access = { canCreate: true, loaded: true, unanswered: false }, formLoads = true, asked = 0;
let dmAnswer: { ok: boolean; channelId?: string; error?: string } = { ok: true, channelId: 'dm-1' };
const rooms = [{ id: 'general', name: 'General', type: 'text' }, { id: 'garden', name: 'Garden Club', type: 'text' }, { id: 'dm-1', name: 'Mira', type: 'dm' }];
const people = [{ id: 'user-2', dbUserId: 2, username: 'Mira', status: 'active' }];

mock.module('$lib/components/chat/ChatHeader.svelte', () => ({ chatSearch: search, chatStageInfo: stage, setChatSearchQuery: (query: string) => search.set({ query, expanded: query !== '' }) }));
mock.module('$lib/confirm', () => ({ confirmAction: async () => sure }));
mock.module('$lib/detachedSession', () => ({ isDetachedWindow: () => ownWindow }));
mock.module('$lib/directionsAssist', () => ({ pushLocalDirectionsCard: async (...args: string[]) => { if (placeFound) called('directions')(...args); return placeFound; } }));
mock.module('$lib/layoutStoreStates', () => ({ isMobile: phone }));
mock.module('$lib/layoutStoreRightPanel', () => ({ closeRightPanel: called('sheet closed') }));
mock.module('$lib/mapWorkspace', () => ({ openFullMapTab: called('map') }));
mock.module('$lib/modelViewportTab', () => ({ openModelViewportSurface: called('3d') }));
const paymentRefusalKey = (now: typeof access) => (now.canCreate ? null : now.loaded && !now.unanswered ? 'payment_sheet.cannot_create' : 'payment_sheet.access_unknown');
mock.module('$lib/payments/paymentAccessStore', () => ({ askPaymentAccess: async () => { asked += 1; return access; }, paymentRefusalKey }));
mock.module('$lib/payments/loadSheet', () => ({ loadPaymentSheet: async () => { if (!formLoads) throw new Error('error loading dynamically imported module'); } }));
mock.module('$lib/plannerWorkspace', () => ({ openPlannerSurface: called('planner') }));
mock.module('$lib/readerWorkspace', () => ({ openReaderSurface: called('reader') }));
mock.module('$lib/scratchpadPanel', () => ({ openScratchpad: called('scratchpad') }));
mock.module('$lib/signOut', () => ({ confirmSignOut: async () => sure, signOutOfShell: signOut }));
mock.module('$lib/workspaceViewBridge', () => ({ workspaceViewSelect: showView }));
mock.module('$lib/socket', () => ({
	channels: writable(rooms), users: writable(people), serverMembers: writable(people), currentUser: me,
	createDM: async () => dmAnswer, dmPanelSignal: { set: (value: { channelId: string }) => called('dm')(value.channelId) },
	pinChannel: called('pin'), unpinChannel: called('unpin')
}));

const { prepareRoomCommand } = await import('./roomCommandRun');
const { CommandRefusal, readRoomLine } = await import('./roomCommands');
const { COMMANDS } = await import('../commands');
const { deletionModeChannel } = await import('../moderationDeleteMode');
const { plannerNewRequest } = await import('../business/plannerBoard');

const pay = (prefill: unknown) => called('pay')(prefill);
/** What the line does, or the words it is refused with. */
async function run(line: string, channelId = 'general'): Promise<string> {
	calls = [];
	const read = readRoomLine(line);
	if (read?.kind !== 'run') throw new Error(`${line} is no command`);
	try {
		await (await prepareRoomCommand(read, { channelId, openPaymentSheet: pay }))();
	} catch (error) {
		if (error instanceof CommandRefusal) return `refused: ${error.message}`;
		throw error;
	}
	return calls.join(', ');
}

beforeEach(() => {
	access = { canCreate: true, loaded: true, unanswered: false }; formLoads = true; asked = 0;
	ownWindow = false; sure = true; placeFound = true; phone.set(false); dmAnswer = { ok: true, channelId: 'dm-1' };
	me.set({ id: 'user-1', dbUserId: 1, username: 'Kai', highestRole: 'owner', roles: ['owner'] });
	stage.set({ channelId: 'general', searchable: true });
	search.set({ query: '', expanded: false });
	signOut.set(called('sign out')); showView.set(called('view'));
	deletionModeChannel.set(null);
	(globalThis as any).window = { dispatchEvent: (event: CustomEvent) => { called('navigate')(event.detail); return true; } };
});

test('no command of the list ends in nothing', async () => {
	for (const { name } of COMMANDS) {
		const line = readRoomLine(`/${name}`);
		if (line?.kind !== 'run' || name === 'help') continue;
		const done = await run(`/${name}`);
		expect([name, done !== '' || get(search).expanded]).toEqual([name, true]);
	}
});

describe('where a command leads', () => {
	test('the planner opens on what was asked for', async () => {
		for (const [line, view] of [['/todo', 'board'], ['/cal', 'calendar'], ['/journal', 'journal'], ['/projects', 'projects']]) {
			expect(await run(line)).toBe('planner');
			expect(get(plannerNewRequest)).toMatchObject({ view, show: true });
		}
	});

	test('/dm finds the person and opens the chat, or says why not', async () => {
		expect(await run('/dm @mira')).toBe('dm dm-1');
		expect(await run('/dm nobody here')).toBe('refused: No one matches “nobody here”.');
		dmAnswer = { ok: false, error: 'Guests cannot create DMs' };
		expect(await run('/dm mira')).toBe('refused: Guests cannot start private conversations. With an account you can message people here.');
		expect(await run('/dm')).toBe('navigate {"preserveRightPanel":true,"view":"dm"}');
	});

	test('/pay opens the form filled in, and says so when this account cannot ask for money', async () => {
		expect(await run('/pay 12,50 pizza')).toBe('pay {"amountInput":"12,50","description":"pizza"}');
		access = { canCreate: false, loaded: true, unanswered: false };
		expect(await run('/pay 5')).toBe('refused: Your account cannot create payments on this server.');
		me.set({ id: 'guest-1' }); asked = 0;
		expect(await run('/pay 5')).toBe('refused: Sign in with a registered account to create payments.');
		expect(asked).toBe(0);
	});

	test('/pay on a line that drops is no "you may not", and the words stay in the field', async () => {
		access = { canCreate: false, loaded: true, unanswered: true };
		expect(await run('/pay 5')).toBe("refused: Couldn't ask the server whether you may request payments. Try again.");
		access = { canCreate: true, loaded: true, unanswered: false }; formLoads = false;
		expect(await run('/pay 5')).toBe("refused: The payment form didn't load. Reload the page and try again.");
	});

	test('/search works in the channel in the middle only', async () => {
		await run('/search cats -by mira');
		expect(get(search)).toEqual({ query: 'cats by:mira', expanded: true });
		expect(await run('/search cats', 'garden')).toStartWith('refused: Search works in the channel in the middle.');
	});

	test('/pin takes this channel or a named one, never a private chat', async () => {
		expect(await run('/pin')).toBe('pin general');
		expect(await run('/unpin #garden club')).toBe('unpin garden');
		expect(await run('/pin cellar')).toBe('refused: No channel is called “cellar”.');
		expect(await run('/pin', 'dm-1')).toBe('refused: Only channels can be bookmarked. Name one after /pin.');
	});

	test('/directions keeps the line when the place is unknown', async () => {
		expect(await run('/where cafe')).toBe('directions general cafe');
		placeFound = false;
		expect(await run('/where nowhere')).toBe('refused: Place "nowhere" was not found.');
	});

	test('/logout asks first', async () => {
		expect(await run('/logout')).toBe('sign out');
		sure = false;
		expect(await run('/logout')).toBe('');
	});

	test('on a phone nothing opens behind the sheet the line was typed in', async () => {
		for (const line of ['/map', '/todo', '/read', '/3d', '/business', '/mainchat']) {
			expect([line, await run(line)]).toEqual([line, expect.not.stringContaining('sheet closed')]);
			phone.set(true);
			expect([line, await run(line)]).toEqual([line, expect.stringMatching(/^sheet closed, ./)]);
			phone.set(false);
		}
	});

	test('a window of its own has no center stage', async () => {
		ownWindow = true;
		expect(await run('/map')).toBe('refused: /map works in the main window. Type it there.');
		expect(await run('/dm mira')).toBe('navigate {"preserveRightPanel":true,"view":"dm","channelId":"dm-1"}');
		expect(await run('/pay 5')).toStartWith('pay ');
	});
});

describe('deletion mode', () => {
	test('is for this channel, after a question, and ends the way it began', async () => {
		await run('/delete');
		expect(get(deletionModeChannel)).toBe('general');
		await run('/delete', 'garden');
		expect(get(deletionModeChannel)).toBe('garden');
		await run('/delete', 'garden');
		expect(get(deletionModeChannel)).toBeNull();
		sure = false;
		await run('/delete');
		expect(get(deletionModeChannel)).toBeNull();
	});

	test('is not for members, nor for private chats', async () => {
		expect(await run('/delete', 'dm-1')).toStartWith('refused: Only moderators and above');
		me.set({ id: 'user-1', dbUserId: 1, highestRole: 'member', roles: ['member'] });
		expect(await run('/delete')).toStartWith('refused: Only moderators and above');
		me.set({ id: 'user-1', dbUserId: 1, highestRole: 'moderator' });
		await run('/delete');
		expect(get(deletionModeChannel)).toBe('general');
	});
});
