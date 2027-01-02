import { throughLens, type Lens } from './projectColors';
import { startOf, type ListedCard } from './sharedCards';

/** The cards the Table and the Timeline list: the chosen group, then the words in the filter field. The board
 * brings the texts of finished cards as soon as there are words. */
export function tableRows(cards: ListedCard[], lens: Lens, query: string, owner: (card: ListedCard) => string): ListedCard[] {
	const term = query.trim().toLowerCase();
	return throughLens(cards, lens).filter(card => !term ||
		[card.taskId, card.title, startOf(card), owner(card)].some(text => text?.toLowerCase().includes(term)));
}
