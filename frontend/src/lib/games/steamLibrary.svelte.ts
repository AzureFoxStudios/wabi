/**
 * What the picker knows about your Steam account: whether it is connected and which games you play most.
 * Asked for when somebody edits, kept in memory until they sign out, and shown to nobody else.
 */
import { onAuthSessionCleared } from '$lib/authSession';
import { getServerUrl } from '$lib/serverUrl';
import type { GameClient } from './client';
import { steamAppId, type LibraryGame, type SteamCapabilities } from './model';

export type LibraryState = 'unknown' | 'loading' | 'ready' | 'hidden' | 'failed';

class SteamLibrary {
	can = $state<SteamCapabilities | null>(null);
	/** Most played first. */
	games = $state.raw<LibraryGame[]>([]);
	/** The most played ones that may be suggested. */
	most = $state.raw<LibraryGame[]>([]);
	state = $state<LibraryState>('unknown');
	#whose = '';

	forget() { this.can = null; this.forgetGames(); }
	/** The account is not connected any more. */
	forgetGames() { this.games = []; this.most = []; this.state = 'unknown'; this.#whose = ''; }

	async ask(client: GameClient): Promise<void> {
		try { this.can = await client.request<SteamCapabilities>('/steam/capabilities'); } catch { /* An older server, or none: then there is only typing. */ }
	}

	/** `steamId`: the connected account; another one than last time is asked for again. */
	async load(client: GameClient, steamId: string | null): Promise<void> {
		const whose = `${getServerUrl()} ${steamId ?? ''}`;
		if (!steamId || !this.can?.library) { this.games = []; this.most = []; this.state = 'unknown'; return; }
		if (this.#whose === whose && (this.state === 'ready' || this.state === 'loading')) return;
		this.#whose = whose;
		this.state = 'loading';
		try {
			const answer = await client.request<{ availability: string; games: LibraryGame[]; suggested?: string[] }>('/steam/library', 'POST');
			if (this.#whose !== whose) return;
			if (answer.availability !== 'available') { this.state = 'hidden'; return; }
			this.games = (Array.isArray(answer.games) ? answer.games : []).filter((game) => typeof game?.title === 'string' && steamAppId(game.key) !== null);
			const known = new Map(this.games.map((game) => [game.key, game]));
			this.most = (answer.suggested ?? []).flatMap((key) => known.get(key) ?? []);
			this.state = 'ready';
		} catch {
			if (this.#whose === whose) this.state = 'failed';
		}
	}
}
export const steamLibrary = new SteamLibrary();
onAuthSessionCleared(() => steamLibrary.forget());
