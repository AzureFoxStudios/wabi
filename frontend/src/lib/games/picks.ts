/**
 * Picking games while editing a profile page. The game board keeps them, with its own revision, so this
 * draft is laid over whatever the board holds when it is saved.
 */
import type { GameClient } from './client';
import { board, type GameBoard, type GameSelection, type LibraryGame } from './model';
import { onProfile, plainTitle } from './shelf';

export const MAX_GAMES = 64;

export interface PicksDraft {
	/** The board as it was loaded. */
	base: GameBoard;
	/** What the profile will show, in this order. */
	picks: GameSelection[];
	/** Keys that a better one took the place of. */
	replaced: string[];
}

export const startPicks = (base: GameBoard): PicksDraft => ({ base, picks: structuredClone(onProfile(base.entries)), replaced: [] });

export const picksChanged = (draft: PicksDraft): boolean => JSON.stringify(draft.picks) !== JSON.stringify(onProfile(draft.base.entries));

/** Somebody wrote something about it, so taking it off the profile must not throw that away. */
const hasWords = (game: GameSelection): boolean => Boolean(game.note.trim() || game.platform.trim() || game.tags.length);

/** The whole board after saving: the picks, then the rest of what the board holds now. */
export function boardWith(draft: PicksDraft, now: readonly GameSelection[] = draft.base.entries): GameSelection[] {
	const picked = new Set(draft.picks.map((game) => game.key)), replaced = new Set(draft.replaced);
	const before = new Set(onProfile(draft.base.entries).map((game) => game.key));
	const rest = now.filter((game) => !picked.has(game.key) && !replaced.has(game.key)).flatMap((game): GameSelection[] => {
		// Private, or put on the profile somewhere else in the meantime.
		if (game.visibility === 'private' || !before.has(game.key)) return [game];
		return hasWords(game) ? [{ ...game, visibility: 'private' }] : [];
	});
	return [...draft.picks, ...rest];
}

/** The same draft on top of a board that changed somewhere else, say in the Games window. */
export function rebase(draft: PicksDraft, now: GameBoard): PicksDraft {
	return picksChanged(draft) ? { base: now, picks: structuredClone(onProfile(boardWith(draft, now.entries))), replaced: draft.replaced } : startPicks(now);
}

export const loadPicks = async (client: GameClient): Promise<PicksDraft> => startPicks(board(await client.request('/games/me')));

/** Saves the picks. When the board changed meanwhile, they are laid over the new one, once. */
export async function savePicks(client: GameClient, draft: PicksDraft): Promise<PicksDraft> {
	const put = async (now: GameBoard) => startPicks(board(await client.request('/games/me', 'PUT', {
		revision: now.revision, entries: boardWith(draft, now.entries), showSteamLink: now.showSteamLink
	})));
	try {
		return await put(draft.base);
	} catch (error) {
		if ((error as { status?: number }).status !== 409) throw error;
		return put(board(await client.request('/games/me')));
	}
}

export interface FoundGame extends LibraryGame { from: 'library' | 'steam' | 'typed'; taken: boolean }

const MAX_OWN = 5;
/**
 * What the search shows for some words: your own library first, then Steam's store, and last the words
 * themselves, for a game that Steam does not have. `library` comes most played first.
 */
export function findRows(words: string, library: readonly LibraryGame[], store: readonly LibraryGame[], taken: ReadonlySet<string>): FoundGame[] {
	const typed = words.trim().replace(/\s+/g, ' '), wanted = plainTitle(typed);
	if (!wanted) return [];
	const rows: FoundGame[] = [], seen = new Set<string>();
	const push = (game: LibraryGame, from: FoundGame['from']) => {
		if (seen.has(game.key)) return;
		seen.add(game.key);
		rows.push({ ...game, from, taken: taken.has(game.key) });
	};
	const rank = (game: LibraryGame) => { const title = plainTitle(game.title); return title === wanted ? 0 : title.startsWith(wanted) ? 1 : 2; };
	library.filter((game) => plainTitle(game.title).includes(wanted)).map((game, index) => ({ game, index }))
		.sort((a, b) => rank(a.game) - rank(b.game) || a.index - b.index).slice(0, MAX_OWN).forEach(({ game }) => push(game, 'library'));
	store.forEach((game) => push(game, 'steam'));
	// Exactly this title goes first wherever it came from: it is what Enter picks.
	rows.sort((a, b) => Number(rank(a) !== 0) - Number(rank(b) !== 0));
	if (!rows.some((row) => rank(row) === 0)) rows.push({ key: '', title: [...typed].slice(0, 120).join(''), from: 'typed', taken: false });
	return rows;
}
