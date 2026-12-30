import { get } from 'svelte/store';
import { currentUser } from '$lib/presenceIdentity';
import { authSessionGeneration, getAuthToken } from '$lib/authSession';
import { getServerUrl } from '$lib/serverUrl';
import { createGameClient } from './client';
import { board, type GameSelection } from './model';

/** Chat suggests only games the sender explicitly shared with this Authority. */
export async function loadSharedGamesForMentions(): Promise<GameSelection[]> {
	const client = createGameClient(() => {
		const server = getServerUrl();
		return { server, userId: String(get(currentUser)?.dbUserId || ''), generation: authSessionGeneration(server), token: getAuthToken(server) };
	});
	try {
		const result = board(await client.request('/games/me'));
		return result.entries.filter((game) => game.visibility === 'server');
	} catch (error) {
		// "No games for this account" is an answer. A line that failed, or a sign-in that has run out, is not: whoever asked may ask again.
		if ((error as { status?: number }).status === 403) return [];
		throw error;
	} finally {
		client.dispose();
	}
}
