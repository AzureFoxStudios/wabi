/** What a profile shows of a game board. The server has already left out everything that is not for others. */
import type { GameSelection } from './model';

/** A title without capitals, spaces and signs, for telling whether two are the same game. */
export const plainTitle = (title: string): string => title.normalize('NFKC').toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

/**
 * Games of `theirs` that are on your own board too. A game typed in by hand has a key of its own on every
 * board, so those are matched by title. Worked out here: nobody else learns what you have.
 */
export function gamesInCommon(theirs: readonly GameSelection[], yours: readonly GameSelection[]): Set<string> {
	const keys = new Set(yours.map((game) => game.key)), titles = new Set(yours.map((game) => plainTitle(game.title)).filter(Boolean));
	return new Set(theirs.filter((game) => keys.has(game.key) || titles.has(plainTitle(game.title))).map((game) => game.key));
}

/** The games for others, in the order their owner gave them. */
export const onProfile = (games: readonly GameSelection[]): GameSelection[] => games.filter((game) => game.visibility === 'server');
