/**
 * Carries out a room command (roomCommands.ts).
 *
 * Everything that can fail happens before the returned step. What cannot be done is refused in
 * words, and the line stays in the field. Otherwise the field empties itself and then runs the
 * step, so that whatever opens keeps the focus it takes.
 */
import { get } from 'svelte/store';
import { requestPlannerView, type PlannerView } from '$lib/business/plannerView';
import { chatSearch, chatStageInfo, setChatSearchQuery } from '$lib/components/chat/ChatHeader.svelte';
import { confirmAction } from '$lib/confirm';
import { isDetachedWindow } from '$lib/detachedSession';
import { comeForward } from '$lib/windowing/panelWindows';
import { resolveDmEntry } from '$lib/dmEntry';
import { findDmDirectoryUserByUsername } from '$lib/dmUserDirectory';
import { dmRefusalKey } from '$lib/guestAccount';
import { _ } from '$lib/i18n';
import { closeRightPanel } from '$lib/layoutStoreRightPanel';
import { isMobile } from '$lib/layoutStoreStates';
import { openFullMapTab } from '$lib/mapWorkspace';
import { openModelViewportSurface } from '$lib/modelViewportTab';
import { deletionModeChannel, userHasModeratorTools } from '$lib/moderationDeleteMode';
import { loadPaymentSheet } from '$lib/payments/loadSheet';
import { askPaymentAccess, paymentRefusalKey } from '$lib/payments/paymentAccessStore';
import { openPlannerSurface } from '$lib/plannerWorkspace';
import { isPrivateConversationType } from '$lib/privacy/privacyState';
import { openReaderSurface } from '$lib/readerWorkspace';
import { openScratchpad } from '$lib/scratchpadPanel';
import { confirmSignOut, signOutOfShell } from '$lib/signOut';
import { channels, createDM, currentUser, dmPanelSignal, pinChannel, serverMembers, unpinChannel, users, type User } from '$lib/socket';
import { workspaceViewSelect } from '$lib/workspaceViewBridge';
import { CommandRefusal, readPayWords, readSearchWords, type RoomCommand, type RoomCommandName } from './roomCommands';

export interface RoomCommandHost {
	/** The room of the field the line was typed in. */
	channelId: string;
	openPaymentSheet: (prefill: { amountInput: string; description: string }) => void;
}

/** These open on the center stage or belong to the shell, and a window of its own has neither. */
const MAIN_WINDOW: readonly RoomCommandName[] = ['todo', 'calendar', 'journal', 'projects', 'business', 'read', '3d', 'map', 'scratch', 'logout'];

function refuse(key: string, values: Record<string, string> = {}): never {
	throw new CommandRefusal(get(_)(key, { values }));
}

function navigate(detail: Record<string, unknown>): void {
	window.dispatchEvent(new CustomEvent('wabi:navigate', { detail: { preserveRightPanel: !get(isMobile), ...detail } }));
}

/** On the center stage. On a phone the chat may be the sheet that lies over it, and would hide what opens. */
function onStage(open: () => void): () => void {
	return () => {
		if (get(isMobile)) closeRightPanel();
		open();
	};
}

function openPlanner(view: PlannerView): void {
	requestPlannerView(view);
	openPlannerSurface();
}

function search(rest: string, channelId: string): () => void {
	const stage = get(chatStageInfo);
	if (!stage?.searchable || stage.channelId !== channelId) refuse('room_cmd.search_elsewhere');
	return () => {
		setChatSearchQuery(readSearchWords(rest));
		chatSearch.update((state) => ({ ...state, expanded: true }));
	};
}

async function openDm(name: string): Promise<() => void> {
	if (!name) return () => navigate({ view: 'dm' });
	const target = findDmDirectoryUserByUsername({
		username: name, onlineUsers: get(users) as User[], serverMembers: get(serverMembers) as User[], currentUser: get(currentUser)
	});
	if (!target) refuse('dm.no_match', { query: name.replace(/^@/, '') });
	const result = await resolveDmEntry({ channels: get(channels), target, createDm: createDM });
	if (result.ok === false) refuse(dmRefusalKey(result.error) ?? 'dm_hub.pending_failed');
	const { channelId } = result;
	return isDetachedWindow() ? () => navigate({ view: 'dm', channelId }) : () => { dmPanelSignal.set({ channelId, otherUser: target }); comeForward(); };
}

function bookmark(name: 'pin' | 'unpin', wanted: string, channelId: string): () => void {
	const rooms = get(channels).filter((channel) => !isPrivateConversationType(channel.type));
	const called = wanted.replace(/^#/, '').toLowerCase();
	const channel = rooms.find((room) => (called ? room.name.toLowerCase() === called : room.id === channelId));
	if (!channel) refuse(called ? 'room_cmd.no_channel' : 'room_cmd.name_a_channel', { name: called ? wanted.replace(/^#/, '') : name });
	return () => void (name === 'pin' ? pinChannel : unpinChannel)(channel.id);
}

type Step = () => void | Promise<void>;

function toggleDeletionMode(channelId: string): Step {
	if (get(deletionModeChannel) === channelId) return () => deletionModeChannel.set(null);
	const inConversation = isPrivateConversationType(get(channels).find((channel) => channel.id === channelId)?.type);
	if (inConversation || !userHasModeratorTools(get(currentUser))) refuse('room_cmd.deletion_staff');
	const words = get(_);
	return async () => {
		if (await confirmAction({ title: words('msgl.deletion_on_title'), body: words('msgl.deletion_on_body'), confirm: words('msgl.deletion_on_btn'), danger: true })) deletionModeChannel.set(channelId);
	};
}

/** The form has to be here before the line leaves the field, or a dropped line takes the amount with it. */
async function askForMoney(rest: string, host: RoomCommandHost): Promise<Step> {
	if (!get(currentUser)?.dbUserId) refuse('ask.payments_sign_in');
	const refusal = paymentRefusalKey(await askPaymentAccess());
	if (refusal) refuse(refusal);
	try {
		await loadPaymentSheet();
	} catch (error) {
		console.warn('[Command] The payment form did not load:', error);
		refuse('payment_sheet.not_loaded');
	}
	return () => host.openPaymentSheet(readPayWords(rest));
}

function leave(): Step {
	const signOut = get(signOutOfShell);
	if (!signOut) refuse('room_cmd.main_window', { name: 'logout' });
	return async () => { if (await confirmSignOut()) signOut(); };
}

export async function prepareRoomCommand({ name, rest }: RoomCommand, host: RoomCommandHost): Promise<Step> {
	if (isDetachedWindow() && MAIN_WINDOW.includes(name)) refuse('room_cmd.main_window', { name });
	switch (name) {
		case 'search': return search(rest, host.channelId);
		case 'dm': return openDm(rest);
		case 'pay': return askForMoney(rest, host);
		case 'directions':
			if (!rest) refuse('dmconv.enter_place');
			// The places come with it, and hardly any chat needs them.
			if (!(await (await import('$lib/directionsAssist')).pushLocalDirectionsCard(host.channelId, rest))) refuse('dmconv.place_not_found', { place: rest });
			return () => {};
		case 'pin':
		case 'unpin': return bookmark(name, rest, host.channelId);
		case 'todo': return onStage(() => openPlanner('board'));
		case 'calendar':
		case 'journal':
		case 'projects': return onStage(() => openPlanner(name));
		case 'business': return onStage(openPlannerSurface);
		case 'mainchat': return onStage(() => { const select = get(workspaceViewSelect); if (select) select('messages'); else navigate({ view: 'chat' }); });
		case 'read': return onStage(openReaderSurface);
		case '3d': return onStage(openModelViewportSurface);
		case 'map': return onStage(openFullMapTab);
		case 'scratch': return openScratchpad;
		case 'logout': return leave();
		case 'delete': return toggleDeletionMode(host.channelId);
		case 'help': return () => {};
	}
}
