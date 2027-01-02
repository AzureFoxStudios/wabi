/** A saved version of a card, with whatever each view needs of it. */
interface Version { taskId: string; revision: number }

/**
 * The history of a project's cards with the versions that are new on this page. A card is its own
 * newest version, so the history of a big project need not come over the line again after every
 * change. `null` when a version in between is missing (two changes since the last look, or a backup
 * that was put back): then only the server has it.
 */
export function withNewVersions<Row extends Version>(history: Row[], cards: Row[]): Row[] | null {
	const latest = new Map<string, number>();
	for (const { taskId, revision } of history) latest.set(taskId, Math.max(latest.get(taskId) ?? 0, revision));
	const changed = cards.filter((card) => card.revision !== (latest.get(card.taskId) ?? 0));
	if (changed.some((card) => card.revision !== (latest.get(card.taskId) ?? 0) + 1)) return null;
	return changed.length ? [...history, ...changed] : history;
}
