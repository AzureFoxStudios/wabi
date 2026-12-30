import type { Briefing } from './projectWorkflow';

/** Only combine returned records. Each source has its own server limit. */
export function activity(data: Briefing) {
	const items = [
		...data.changes.items.map(row => ({ kind: 'card' as const, row, at: row.atMicros })),
		...data.reviewed.items.map(row => ({ kind: 'review' as const, row, at: row.updatedAtMicros })),
		...data.pages.items.map(row => ({ kind: 'page' as const, row, at: row.updatedAtMicros })),
		...data.threads.items.map(row => ({ kind: 'thread' as const, row, at: row.lastPostAtMicros })),
		...data.decided.items.map(row => ({ kind: 'decision' as const, row, at: row.decidedAtMicros ?? row.updatedAtMicros }))
	].sort((a, b) => b.at - a.at);
	const total = data.changes.total + data.reviewed.total + data.pages.total + data.threads.total + data.decided.total;
	return { items, total };
}

export function orderedQuestions(rows: Briefing['questions']['items']) {
	return [...rows].sort((a, b) =>
		(a.decision.deadlineMillis ?? Infinity) - (b.decision.deadlineMillis ?? Infinity)
		|| Number(b.priority === 'urgent') - Number(a.priority === 'urgent'));
}

export function personalFirst<T>(items: T[], mine: (item: T) => boolean) {
	return [...items].sort((a, b) => Number(mine(b)) - Number(mine(a)));
}
