import { expect, test } from 'bun:test';
import { activity, orderedQuestions, personalFirst } from './briefingView';
import type { Briefing } from './projectWorkflow';

test('a capped source keeps its full count while the five feeds interleave by event time', () => {
	const feed = activity({
		changes: { items: [{ atMicros: 20 }], total: 42 },
		reviewed: { items: [{ updatedAtMicros: 15 }], total: 1 },
		pages: { items: [{ updatedAtMicros: 17 }], total: 1 },
		threads: { items: [{ lastPostAtMicros: 18 }], total: 1 },
		decided: { items: [{ decidedAtMicros: 16, updatedAtMicros: 21 }], total: 1 }
	} as Briefing);
	expect(feed.total).toBe(46);
	expect(feed.items.map(item => item.kind)).toEqual(['card', 'thread', 'page', 'decision', 'review']);
});

test('deadlines and explicit urgency order questions without mutating the server list', () => {
	const rows = [null, 8, 2, null].map((deadlineMillis, i) => ({
		taskId: String(i), decision: { deadlineMillis }, priority: i === 3 ? 'urgent' : 'medium'
	})) as Briefing['questions']['items'];
	expect(orderedQuestions(rows).map(r => r.taskId)).toEqual(['2', '1', '3', '0']);
	expect(personalFirst(rows, r => r.taskId === '1').map(r => r.taskId)).toEqual(['1', '0', '2', '3']);
	expect(rows[0].taskId).toBe('0');
});
