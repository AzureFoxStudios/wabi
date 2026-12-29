import { throughLens, type Lens } from './projectColors';
import type { ProjectCard } from './sharedCards';

/** The cards the Table and the Timeline list: the chosen group, then the words in the filter field. */
export function tableRows(cards: ProjectCard[], lens: Lens, query: string, owner: (card: ProjectCard) => string): ProjectCard[] {
	const term = query.trim().toLowerCase();
	return throughLens(cards, lens).filter(card => !term ||
		[card.taskId, card.title, card.description, owner(card)].some(text => text?.toLowerCase().includes(term)));
}
