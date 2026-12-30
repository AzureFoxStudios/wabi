/** The lists of roomAiAccounts.ts wired to the app: which server, who is signed in, which token. */
import { derived, get } from 'svelte/store';
import { ensureFreshAccessToken } from '$lib/api/authRefresh';
import { getAuthToken, onAuthSessionCleared } from '$lib/authSession';
import { activeServerUrl } from '$lib/serverUrl';
import { isGuestAccount } from '$lib/guestAccount';
import { currentUser, serverMembers } from '$lib/presenceIdentity';
import { authorAccountId, dropAiLists, noteAiAuthor, placeKey, refreshRoomAiAccounts, roomAiLists, type AiListDeps, type AiPlace, type RoomAiAccounts } from './roomAiAccounts';

const deps: AiListDeps = {
	token: async (server) => {
		await ensureFreshAccessToken(server).catch(() => undefined);
		return getAuthToken(server);
	},
	later: (work, ms) => void setTimeout(work, ms),
	fetch: (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(20_000) })
};
onAuthSessionCleared((server) => dropAiLists(server));

const viewer = derived([activeServerUrl, currentUser], ([$server, $user]) => {
	const account = $user ? String($user.dbUserId ?? $user.id ?? '') : '';
	return $server && account ? { server: $server, account } : null;
});

/** The list of a room as the signed-in account may see it; undefined while nothing was asked. */
export const roomAiListOf = derived([roomAiLists, viewer], ([$lists, $viewer]) =>
	(channel: string | null | undefined): RoomAiAccounts | undefined => ($viewer && channel ? $lists[placeKey({ ...$viewer, channel })] : undefined));

const bots = derived(serverMembers, ($members) => new Set($members.filter((member) => member.isBot === true).map((member) => member.dbUserId)));
/** Whether this server has any AI account at all. A guest knows only the people of a few rooms, so for a guest it may always have one. */
export const anyAiHere = derived([bots, currentUser], ([$bots, $user]) => $bots.size > 0 || isGuestAccount($user));
/**
 * Whether this message is by an AI account. An older message has no mark of its own, and an AI
 * that is not connected is missing among the people online, so the member list is asked too.
 */
export const isAiAuthor = derived(bots, ($bots) => (message: { userId?: string; isBot?: boolean }, author?: { isBot?: boolean }): boolean =>
	Boolean(author?.isBot || message.isBot || $bots.has(authorAccountId(message.userId) ?? undefined)));

const here = (channel: string | null | undefined): AiPlace | null => {
	const who = get(viewer);
	return who && channel ? { ...who, channel } : null;
};

export async function refreshRoomAis(channel: string | null | undefined): Promise<void> {
	const place = here(channel);
	if (place) await refreshRoomAiAccounts(place, deps);
}

/** Called for a message an AI wrote. Asks the server only when it does not know that AI. */
export function wantAiAuthor(channel: string | null | undefined, userId: string | null | undefined): void {
	const place = here(channel);
	if (place) noteAiAuthor(place, userId, deps);
}
