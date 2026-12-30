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

/** Older servers also return resumable cards in ready. Never count unseen mixed rows as starts. */
export function starts(data: Briefing) {
	const held = new Set([...data.reviews.items, ...data.questions.items, ...data.blocked.items,
		...data.inProgress.items].map(row => row.taskId));
	const items = data.ready.items.filter(card => card.status === 'todo' && !held.has(card.taskId)
		&& (card.assigneeUserId == null || card.yours));
	const jam = (title: string) => title.trimStart().startsWith('[JAM MUST]');
	items.sort((a, b) => Number(jam(b.title)) - Number(jam(a.title)) || Number(b.yours) - Number(a.yours));
	return { items, total: items.length === data.ready.items.length ? data.ready.total : items.length };
}

/** Prefer outcomes over routine edits, keeping the preview and full history chronological. */
export function preview(items: ReturnType<typeof activity>['items'], limit = 5) {
	const highlights = items.filter(event => event.kind !== 'card'
		|| event.row.news.some(news => news !== 'edited' && news !== 'order_changed')).slice(0, limit);
	const chosen = new Set(highlights);
	for (const item of items) {
		if (chosen.size >= limit) break;
		chosen.add(item);
	}
	return items.filter(item => chosen.has(item));
}
