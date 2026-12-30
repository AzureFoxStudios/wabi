/**
 * A project's cards on a calendar, and a person's own cards in My Planner. Pure functions, so the
 * rules are tested without a browser. The month grid itself is shared with My Planner
 * (plannerCalendar.ts); a card's due day is read the way the board reads it (plannerBoard.calendarDay).
 */
import { dayKey, dueDay, moveDay } from './plannerCalendar';
import { daysFromToday, isClosedStatus } from './plannerBoard';
import type { ProjectCard } from './sharedCards';
import type { Todo } from './types';

export type CalendarSpan = 'month' | 'week' | 'list';
export const CALENDAR_SPANS: readonly CalendarSpan[] = ['month', 'week', 'list'];

/** What belongs on the calendar: finished cards stay, archived and set-aside ones do not. */
export function calendarCards(cards: readonly ProjectCard[]): ProjectCard[] {
	return cards.filter((card) => !card.isArchived && card.status !== 'archived' && card.status !== 'scrapped');
}

const URGENCY: Record<ProjectCard['priority'], number> = { urgent: 0, high: 1, medium: 2, low: 3 };
/** Open work first, the most urgent on top, so what a full day hides is what matters least. */
function byWeight(a: ProjectCard, b: ProjectCard): number {
	return Number(a.status === 'done') - Number(b.status === 'done')
		|| URGENCY[a.priority] - URGENCY[b.priority]
		|| a.title.localeCompare(b.title);
}

/** Dated cards by the day they are due. */
export function cardsByDay(cards: readonly ProjectCard[]): Map<string, ProjectCard[]> {
	const days = new Map<string, ProjectCard[]>();
	for (const card of cards) {
		if (card.dueDateMillis == null) continue;
		const key = dayKey(dueDay(card.dueDateMillis));
		const list = days.get(key);
		if (list) list.push(card);
		else days.set(key, [card]);
	}
	for (const list of days.values()) list.sort(byWeight);
	return days;
}

/** The seven days of the week that holds `day`. */
export function weekOf(day: Date): Date[] {
	const first = moveDay(day, 'Home');
	return Array.from({ length: 7 }, (_, index) => new Date(first.getFullYear(), first.getMonth(), first.getDate() + index));
}

/** How a due day is stored: noon there, as the card's form does (sharedCards.dayMillis). */
export function noonOf(day: Date): number {
	return new Date(day.getFullYear(), day.getMonth(), day.getDate(), 12).getTime();
}

/** The day as a date field writes it. */
export function dayField(day: Date): string {
	return `${String(day.getFullYear()).padStart(4, '0')}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`;
}

export function isLate(card: Pick<ProjectCard, 'status' | 'dueDateMillis'>, now = Date.now()): boolean {
	return card.dueDateMillis != null && !isClosedStatus(card.status) && daysFromToday(card.dueDateMillis, now) < 0;
}

/** The mark of a card on the calendar. Only what needs a look has a colour. */
export function cardMark(card: Pick<ProjectCard, 'status' | 'dueDateMillis' | 'priority'>, now = Date.now()): 'done' | 'danger' | 'warn' | 'quiet' {
	if (card.status === 'done') return 'done';
	if (isLate(card, now) || card.priority === 'urgent') return 'danger';
	return card.priority === 'high' ? 'warn' : 'quiet';
}

/**
 * A project card shown among My Planner's own tasks. It is only ever drawn: it is not written to the
 * Planner's storage, its export or its board, and changing it changes the card in the project.
 */
export type ProjectTask = Todo & { card: ProjectCard; projectName: string };

export function isProjectTask(todo: Todo): todo is ProjectTask {
	return 'card' in todo;
}

/** The open cards of one project that have a date and this person's name on them. */
export function myProjectTasks(cards: readonly ProjectCard[], userId: number, projectName: string): ProjectTask[] {
	return cards
		.filter((card) => card.assigneeUserId === userId && card.dueDateMillis != null && !card.isArchived && !isClosedStatus(card.status))
		.map((card) => ({
			id: `project-card:${card.channelId}:${card.taskId}`,
			title: card.title,
			status: card.status,
			priority: card.priority,
			dueDate: card.dueDateMillis!,
			createdAt: Math.floor(card.createdAtMicros / 1000),
			updatedAt: Math.floor(card.updatedAtMicros / 1000),
			createdBy: String(card.createdByUserId),
			assignedTo: String(userId),
			card,
			projectName
		}));
}
