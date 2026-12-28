/** What a profile shows of a game board. The server has already left out everything that is not for others. */
import type { GameSelection } from './model';

const plain = (title: string) => title.normalize('NFKC').toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

/**
 * Games of `theirs` that are on your own board too. A game typed in by hand has a key of its own on every
 * board, so those are matched by title. Worked out here: nobody else learns what you have.
 */
export function gamesInCommon(theirs: readonly GameSelection[], yours: readonly GameSelection[]): Set<string> {
	const keys = new Set(yours.map((game) => game.key)), titles = new Set(yours.map((game) => plain(game.title)).filter(Boolean));
	return new Set(theirs.filter((game) => keys.has(game.key) || titles.has(plain(game.title))).map((game) => game.key));
}

/** What you could play together first, then favourites, then what is being played, then the rest as it was. */
export function shelfOrder(games: readonly GameSelection[], common: ReadonlySet<string>): GameSelection[] {
	const weight = (game: GameSelection) =>
		(common.has(game.key) && game.invitations ? 8 : 0) + (common.has(game.key) ? 4 : 0) + (game.favorite ? 2 : 0) + (game.rotation ? 1 : 0);
	return games.filter((game) => game.visibility === 'server').map((game, index) => ({ game, index }))
		.sort((a, b) => weight(b.game) - weight(a.game) || a.index - b.index).map(({ game }) => game);
}
