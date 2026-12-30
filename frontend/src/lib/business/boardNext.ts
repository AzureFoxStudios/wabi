type Work = {
	taskId: string; title: string; status: string; priority: string; isArchived: boolean;
	dueDateMillis: number | null; createdAtMicros: number; assigneeUserId: number | null;
	stillWaitingOn?: string[]; blockedReason?: string | null; decision?: unknown;
};
const priority: Record<string, number> = { urgent: 0, high: 1, medium: 2, low: 3 };

/** Jam boards mark what the entry cannot do without in the card's title. The server reads the same tag for Catch up. */
export const isJamMust = (title: string) => /^\s*\[JAM MUST\]/i.test(title);

/** A card in one of the two lanes people work from. */
export const isQueued = (card: Pick<Work, 'status' | 'isArchived'>) =>
	!card.isArchived && (card.status === 'todo' || card.status === 'in_progress');

/**
 * The card `me` should take next, in the order of "Ready to start" on Catch up (`next_cards_for` in project_briefing.rs): what a jam
 * entry needs, your own, the most urgent, the one most others wait for, the first one due, the oldest.
 * Never one that somebody else holds, that is blocked or that waits.
 */
export function boardNext<T extends Work>(cards: T[], me: number | null): T | null {
	const unlocks = new Map<string, number>();
	for (const card of cards) {
		if (card.isArchived || ['done', 'scrapped', 'archived'].includes(card.status)) continue;
		for (const id of new Set(card.stillWaitingOn)) unlocks.set(id, (unlocks.get(id) ?? 0) + 1);
	}
	const mine = (card: Work) => me != null && card.assigneeUserId === me;
	return cards.filter(c => isQueued(c) && (c.assigneeUserId == null || mine(c)) && !c.blockedReason?.trim() && !c.decision && !c.stillWaitingOn?.length)
		.sort((a, b) => Number(isJamMust(b.title)) - Number(isJamMust(a.title))
			|| Number(mine(b)) - Number(mine(a))
			|| (priority[a.priority] ?? 9) - (priority[b.priority] ?? 9)
			|| (unlocks.get(b.taskId) ?? 0) - (unlocks.get(a.taskId) ?? 0)
			|| (a.dueDateMillis ?? Infinity) - (b.dueDateMillis ?? Infinity)
			|| a.createdAtMicros - b.createdAtMicros
			|| a.taskId.localeCompare(b.taskId))[0] ?? null;
}
