import { expect, test } from 'bun:test';
import { activity, preview, starts, orderedQuestions, personalFirst } from './briefingView';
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

test('mixed ready payload excludes active, held and someone else’s cards and surfaces jam essentials', () => {
	const cards = Array.from({ length: 400 }, (_, i) => ({
		taskId: String(i), title: i === 54 ? '[JAM MUST] Export' : 'Polish',
		status: i < 20 ? 'in_progress' : i < 55 ? 'todo' : i < 393 ? 'done' : i < 399 ? 'ideas' : 'scrapped',
		assigneeUserId: i === 23 ? 9 : i === 24 ? 7 : null, yours: i === 24
	}));
	const data = {
		ready: { items: cards, total: 400 }, inProgress: { items: cards.slice(0, 20) },
		reviews: { items: [cards[20]] }, questions: { items: [cards[21]] }, blocked: { items: [cards[22]] }
	} as unknown as Briefing;
	const result = starts(data);
	expect(result.total).toBe(31);
	expect(result.items.map(c => c.taskId)).toEqual(['54', ...cards.slice(24, 54).map(c => c.taskId)]);
	expect(data.ready.items[0].taskId).toBe('0');
});

test('recent outcomes survive an edit burst without dropping any expanded history', () => {
	const items = Array.from({ length: 50 }, (_, i) => ({
		kind: 'card', row: { news: [i === 30 ? 'finished' : 'edited'] }, at: 50 - i
	})) as ReturnType<typeof activity>['items'];
	expect(preview(items).map(i => i.at)).toEqual([50, 49, 48, 47, 20]);
	expect(items).toHaveLength(50);
});
