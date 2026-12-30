type Work = {
	taskId: string; title: string; status: string; priority: string; isArchived: boolean;
	dueDateMillis: number | null; updatedAtMicros: number;
	stillWaitingOn?: string[]; blockedReason?: string | null; decision?: unknown;
};
const priority: Record<string, number> = { urgent: 0, high: 1, medium: 2, low: 3 };

/** Jam boards mark what the entry cannot do without in the card's title. The server reads the same tag for Catch up. */
export const isJamMust = (title: string) => /^\s*\[JAM MUST\]/i.test(title);

/** An actionable card that releases other work comes before a merely occupied lane.
 * The explicit title tag is used by jam boards. No stored priority or status changes. */
export function boardNext<T extends Work>(cards: T[]): T | null {
	const open = cards.filter(c => !c.isArchived && (c.status === 'todo' || c.status === 'in_progress'));
	const unlocks = new Map<string, number>();
	for (const card of open) {
		for (const id of new Set(card.stillWaitingOn)) unlocks.set(id, (unlocks.get(id) ?? 0) + 1);
	}
	const must = (card: Work) => Number(isJamMust(card.title));
	return open.filter(c => !c.blockedReason?.trim() && !c.decision && !c.stillWaitingOn?.length)
		.sort((a, b) => must(b) - must(a)
			|| (unlocks.get(b.taskId) ?? 0) - (unlocks.get(a.taskId) ?? 0)
			|| (priority[a.priority] ?? 9) - (priority[b.priority] ?? 9)
			|| (a.dueDateMillis ?? Infinity) - (b.dueDateMillis ?? Infinity)
			|| b.updatedAtMicros - a.updatedAtMicros
			|| a.taskId.localeCompare(b.taskId))[0] ?? null;
}
