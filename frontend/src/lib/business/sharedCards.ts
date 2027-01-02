/**
 * Shared project cards: the card as the server sends it, the draft the card editor works on, and
 * the fields a save sends back. Pure, so the round trip is tested without a browser.
 */
import { calendarDay } from './plannerBoard';
import type { Todo, TodoStatus } from './types';

export type CardPriority = Todo['priority'];
export type ChecklistItem = { id: string; title: string; done: boolean };
export type CardDecision = { question: string; fallback: string; deadlineMillis: number | null };

export type ProjectCard = {
	taskId: string;
	channelId: string;
	title: string;
	description: string;
	status: TodoStatus;
	priority: CardPriority;
	dueDateMillis: number | null;
	assigneeUserId: number | null;
	createdByUserId: number;
	updatedByUserId: number;
	notes: string;
	checklist: ChecklistItem[];
	relatedTaskIds: string[];
	humanEstimateMinutes: number | null;
	createdAtMicros: number;
	updatedAtMicros: number;
	revision: number;
	isArchived: boolean;
	blockedReason?: string | null;
	decision?: CardDecision | null;
	/** Cards that have to be finished before this one. An older server sends none of these three. */
	waitsOnTaskIds?: string[];
	/** Those of them that are still open, and the open cards that wait for this one: worked out by the server. */
	stillWaitingOn?: string[];
	waitedForBy?: string[];
};

/**
 * A finished card as the list brings it: nearly all the text of a big project is in those, and a board shows
 * one line of it. The texts come when somebody opens the card, copies it or searches (`wholeCard`, projectCardApi.ts).
 */
export type ShortCard = Omit<ProjectCard, 'description' | 'notes' | 'checklist'> & {
	/** The first line of its description, and how far its checklist was. */
	short: { start: string; steps: number; ticked: number };
};
export type ListedCard = ProjectCard | ShortCard;
export const isShort = (card: ListedCard): card is ShortCard => 'short' in card;
/** Enough for a place that shows a line or two. */
export const startOf = (card: ListedCard): string => (!isShort(card) ? card.description : [...card.short.start].length < START ? card.short.start : `${card.short.start.trimEnd()}…`);
/** As much of it as the server gives (`without_texts` in api/project_tasks.rs). */
const START = 80;
/** The checklist in numbers, or null without one. */
export function stepsOf(card: Pick<ProjectCard, 'checklist'> | Pick<ShortCard, 'short'>): { done: number; total: number } | null {
	if ('short' in card) return card.short.steps ? { done: card.short.ticked, total: card.short.steps } : null;
	const list = card.checklist ?? [];
	return list.length ? { done: list.filter((item) => item.done).length, total: list.length } : null;
}

export type ProjectMember = { id: number; name: string; isBot: boolean };

/** What the editor's fields hold: dates and hours as the inputs write them, "" for no assignee. */
export interface CardDraft {
	title: string;
	description: string;
	status: TodoStatus;
	priority: CardPriority;
	dueDate: string;
	assigneeUserId: string;
	estimateHours: number | null;
	blockedReason: string;
	needsDecision: boolean;
	decisionQuestion: string;
	decisionFallback: string;
	decisionDeadline: string;
	checklist: ChecklistItem[];
	notes: string;
	relatedTaskIds: string[];
	waitsOnTaskIds: string[];
}

/** The day the board names on the card. The UTC day would be the day before at UTC+13, so every save there would move the date. */
const dayInput = (millis: number | null | undefined): string => {
	if (millis == null) return '';
	const at = new Date(calendarDay(millis));
	return `${String(at.getFullYear()).padStart(4, '0')}-${String(at.getMonth() + 1).padStart(2, '0')}-${String(at.getDate()).padStart(2, '0')}`;
};
/** Noon of the day picked. A day nobody changed keeps its stored time: noon here can be another day where a teammate lives. */
const dayMillis = (day: string, stored?: number | null): number | null => {
	if (stored != null && dayInput(stored) === day) return stored;
	return day ? new Date(`${day}T12:00:00`).getTime() : null;
};

/** The draft for a card, or for a new card in `status`. */
export function cardDraft(card: ProjectCard | null, status: TodoStatus = 'todo'): CardDraft {
	return {
		title: card?.title ?? '',
		description: card?.description ?? '',
		status: card?.status ?? status,
		priority: card?.priority ?? 'medium',
		dueDate: dayInput(card?.dueDateMillis),
		assigneeUserId: card?.assigneeUserId == null ? '' : String(card.assigneeUserId),
		estimateHours: card?.humanEstimateMinutes == null ? null : card.humanEstimateMinutes / 60,
		blockedReason: card?.blockedReason ?? '',
		needsDecision: Boolean(card?.decision),
		decisionQuestion: card?.decision?.question ?? '',
		decisionFallback: card?.decision?.fallback ?? '',
		decisionDeadline: dayInput(card?.decision?.deadlineMillis),
		checklist: (card?.checklist ?? []).map((item) => ({ ...item })),
		notes: card?.notes ?? '',
		relatedTaskIds: [...(card?.relatedTaskIds ?? [])],
		waitsOnTaskIds: [...(card?.waitsOnTaskIds ?? [])]
	};
}

/** The fields a save sends. `status` overrides the draft's (archiving keeps every other edit); `card` is the one on the board now. */
export function cardFields(draft: CardDraft, status: TodoStatus = draft.status, card: ProjectCard | null = null) {
	const question = draft.decisionQuestion.trim();
	return {
		title: draft.title.trim(),
		description: draft.description,
		status,
		priority: draft.priority,
		dueDateMillis: dayMillis(draft.dueDate, card?.dueDateMillis),
		assigneeUserId: draft.assigneeUserId ? Number(draft.assigneeUserId) : null,
		notes: draft.notes,
		checklist: draft.checklist,
		relatedTaskIds: draft.relatedTaskIds,
		waitsOnTaskIds: draft.waitsOnTaskIds,
		humanEstimateMinutes: draft.estimateHours == null ? null : Math.round(draft.estimateHours * 60),
		blockedReason: draft.blockedReason.trim() || null,
		decision:
			draft.needsDecision && question
				? { question, fallback: draft.decisionFallback.trim(), deadlineMillis: dayMillis(draft.decisionDeadline, card?.decision?.deadlineMillis) }
				: null
	};
}

/** Whether a draft holds anything the opened card does not. */
export function draftChanged(draft: CardDraft, opened: CardDraft): boolean {
	return JSON.stringify(draft) !== JSON.stringify(opened);
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * A checklist two people changed at once, point by point: a tick of theirs stays next to a new point of mine.
 * `clash` says that both wrote something else at the same point, or that one took away what the other changed.
 */
export function mergeChecklist(opened: ChecklistItem[], mine: ChecklistItem[], theirs: ChecklistItem[]): { list: ChecklistItem[]; clash: boolean } {
	const by = (list: ChecklistItem[]) => new Map(list.map((item) => [item.id, item]));
	const [was, here, there] = [by(opened), by(mine), by(theirs)];
	let clash = false;
	const merged = (id: string): ChecklistItem[] => {
		const [old, my, their] = [was.get(id), here.get(id), there.get(id)];
		if (!my || !their) {
			const left = my ?? their!;
			if (!old) return [left]; // new, from one of the two
			if (same(left, old)) return []; // taken away by the other one
			clash = true;
			return [left];
		}
		const title = my.title === old?.title ? their.title : my.title;
		if (title !== their.title && their.title !== old?.title) clash = true;
		return [{ ...their, title, done: my.done === old?.done ? their.done : my.done }];
	};
	// Whoever moved points decides about the order, this person first. What only the other one has goes behind the point it stood behind.
	const kept = mine.filter((item) => was.has(item.id)).map((item) => item.id);
	const unmoved = same(kept, opened.filter((item) => here.has(item.id)).map((item) => item.id));
	const [first, second] = unmoved ? [theirs, mine] : [mine, theirs];
	const order = first.map((item) => item.id);
	second.forEach((item, at) => {
		if (!order.includes(item.id)) order.splice(at ? order.indexOf(second[at - 1].id) + 1 : 0, 0, item.id);
	});
	return { list: order.flatMap(merged), clash };
}

const DECISION = ['needsDecision', 'decisionQuestion', 'decisionFallback', 'decisionDeadline'] as const;

/**
 * Somebody saved the card while it was open here. What only they changed is taken over, what only this
 * person changed stays, and where both changed the same field this person's text stays and `both` names
 * the field, so that saving never takes away something nobody has seen.
 */
export function mergeCardDraft(opened: CardDraft, draft: CardDraft, theirs: CardDraft): { draft: CardDraft; both: (keyof CardDraft)[] } {
	const merged = { ...draft } as Record<keyof CardDraft, unknown>, both: (keyof CardDraft)[] = [];
	// One of the two took the question away and the other one worked on it: those fields mean nothing one by one.
	const split = draft.needsDecision !== theirs.needsDecision && [draft, theirs].every((one) => DECISION.some((key) => !same(one[key], opened[key])));
	if (split) both.push('needsDecision');
	for (const key of Object.keys(theirs) as (keyof CardDraft)[]) {
		if (split && (DECISION as readonly string[]).includes(key)) continue;
		if (same(theirs[key], opened[key]) || same(theirs[key], draft[key])) continue;
		if (same(draft[key], opened[key])) merged[key] = theirs[key];
		else if (key === 'checklist') {
			const { list, clash } = mergeChecklist(opened.checklist, draft.checklist, theirs.checklist);
			merged.checklist = list;
			if (clash) both.push(key);
		} else both.push(key);
	}
	return { draft: merged as unknown as CardDraft, both };
}

/** A portable saved snapshot. Keep the allowlist explicit, including nested records. */
export function cardHandoff(card: ProjectCard, cards: ListedCard[], members: ProjectMember[]): string {
	const assignee = members.find((member) => member.id === card.assigneeUserId);
	const day = (value?: number | null) =>
		value != null && Number.isFinite(new Date(value).getTime()) ? dayInput(value) : null;
	const decision = card.decision;
	const snapshot = {
		channelId: card.channelId,
		taskId: card.taskId,
		revision: card.revision,
		title: card.title,
		description: card.description,
		status: card.status,
		priority: card.priority,
		assignee: card.assigneeUserId == null ? null : { id: card.assigneeUserId, name: assignee?.name ?? null },
		dueDate: day(card.dueDateMillis),
		blockedReason: card.blockedReason || null,
		decision: decision ? {
			state: 'pending',
			question: decision.question,
			proposedFallback: decision.fallback,
			deadline: day(decision.deadlineMillis)
		} : null,
		checklist: (card.checklist ?? []).map(({ title, done }) => ({ title, done })),
		notes: card.notes,
		linkedCards: (card.relatedTaskIds ?? []).map((taskId) => {
			const linked = cards.find((item) => item.channelId === card.channelId && item.taskId === taskId);
			if (!linked) return { taskId, unavailable: true };
			if (linked.isArchived) return { taskId, archived: true };
			return { taskId, title: linked.title, status: linked.status };
		})
	};
	// JSON quotes multiline input. Also escape directional controls and Unicode line breaks.
	return JSON.stringify(snapshot, null, 2).replace(/[\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g,
		(char) => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'));
}
