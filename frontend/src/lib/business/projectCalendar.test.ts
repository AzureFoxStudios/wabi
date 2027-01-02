import { describe, expect, test } from 'bun:test';
import { calendarCards, cardMark, cardsByDay, dayField, isLate, isProjectTask, myProjectTasks, noonOf, weekOf } from './projectCalendar';
import { dayKey, overdueTasks, tasksByDay } from './plannerCalendar';
import type { ProjectCard } from './sharedCards';

const at = (year: number, month: number, day: number, hour = 12) => new Date(year, month - 1, day, hour).getTime();
const NOW = at(2026, 12, 28, 15);
const card = (taskId: string, more: Partial<ProjectCard> = {}): ProjectCard => ({
	taskId, channelId: 'stall', title: taskId, description: '', status: 'todo', priority: 'medium', dueDateMillis: at(2026, 12, 30),
	assigneeUserId: null, createdByUserId: 2, updatedByUserId: 2, notes: '', checklist: [], relatedTaskIds: [], humanEstimateMinutes: null,
	createdAtMicros: 1_000_000, updatedAtMicros: 2_000_000, revision: 1, isArchived: false, ...more
});
const names = (cards: readonly { taskId: string }[] = []) => cards.map((item) => item.taskId);

describe('the cards on a project calendar', () => {
	test('finished cards stay, archived and set-aside ones do not', () => {
		expect(names(calendarCards([card('open'), card('done', { status: 'done' }), card('aside', { status: 'scrapped' }), card('gone', { isArchived: true })]))).toEqual(['open', 'done']);
	});

	test('a card stands on its due day, the weightiest first and finished ones last', () => {
		const days = cardsByDay([
			card('done', { status: 'done', priority: 'urgent' }), card('b'), card('a'), card('urgent', { priority: 'urgent' }),
			card('other day', { dueDateMillis: at(2026, 12, 31) }), card('no date', { dueDateMillis: null })
		]);
		expect(names(days.get(dayKey(new Date(2026, 11, 30))))).toEqual(['urgent', 'a', 'b', 'done']);
		expect(names(days.get(dayKey(new Date(2026, 11, 31))))).toEqual(['other day']);
		expect(days.size).toBe(2);
	});

	test('a day saved as UTC midnight stands on that day, as on the board', () => {
		expect([...cardsByDay([card('utc', { dueDateMillis: Date.UTC(2026, 11, 30) })]).keys()]).toEqual([dayKey(new Date(2026, 11, 30))]);
	});

	test('a week is the seven days around a day, across a year and in order', () => {
		const week = weekOf(new Date(2026, 11, 30));
		expect(week.map(dayField)).toEqual(['2026-12-27', '2026-12-28', '2026-12-29', '2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02']);
	});

	test('a card moved to a day is due at noon there', () => {
		expect(noonOf(new Date(2026, 11, 31, 23, 50))).toBe(at(2026, 12, 31));
	});

	test('late means open and before today; the mark says late or urgent, high, or done', () => {
		const late = { dueDateMillis: at(2026, 12, 27) };
		expect([isLate(card('x', late), NOW), isLate(card('x', { ...late, status: 'done' }), NOW), isLate(card('x', { dueDateMillis: at(2026, 12, 28, 1) }), NOW), isLate(card('x', { dueDateMillis: null }), NOW)]).toEqual([true, false, false, false]);
		expect([cardMark(card('x', late), NOW), cardMark(card('x', { priority: 'urgent' }), NOW), cardMark(card('x', { priority: 'high' }), NOW), cardMark(card('x'), NOW), cardMark(card('x', { ...late, status: 'done' }), NOW)]).toEqual(['danger', 'danger', 'warn', 'quiet', 'done']);
	});
});

describe('my project cards in My Planner', () => {
	test('only open cards with a date and my name', () => {
		const mine = { assigneeUserId: 7 };
		const tasks = myProjectTasks([
			card('mine', mine), card('somebody else', { assigneeUserId: 8 }), card('nobody'), card('no date', { ...mine, dueDateMillis: null }),
			card('done', { ...mine, status: 'done' }), card('aside', { ...mine, status: 'scrapped' }), card('archived', { ...mine, isArchived: true })
		], 7, 'Market stall');
		expect(tasks.map((task) => [task.title, task.projectName, task.id])).toEqual([['mine', 'Market stall', 'project-card:stall:mine']]);
		expect(isProjectTask(tasks[0])).toBe(true);
	});

	test('the Planner calendar reads them as it reads its own tasks', () => {
		const [task] = myProjectTasks([card('late', { assigneeUserId: 7, dueDateMillis: at(2026, 12, 26) })], 7, 'Market stall');
		expect(overdueTasks([task], NOW)).toEqual([task]);
		expect(tasksByDay([task]).get(dayKey(new Date(2026, 11, 26)))).toEqual([task]);
		const { card: _card, projectName: _name, ...own } = task;
		expect(isProjectTask(own)).toBe(false);
	});
});
