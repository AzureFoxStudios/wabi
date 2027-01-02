/** The menus of tasks, project cards and projects, for every list and calendar that shows them. */
import { get } from 'svelte/store';
import { _ } from '$lib/i18n';
import { confirmAction } from '$lib/confirm';
import type { Thing } from '$lib/context-menu/openThing';
import type { Choice, Remove } from '$lib/context-menu/thingItems';
import { cardLink, ownTab } from '$lib/context-menu/thingLinks';
import { completedAtFor, laneLabel } from './plannerBoard';
import { wholeCard } from './projectCardApi';
import type { ProjectTask } from './projectCalendar';
import { isShort, type ListedCard } from './sharedCards';
import { deleteTodo, updateTodo, visibleKanbanColumns } from './store';
import type { KanbanColumn, Project, Todo, TodoStatus } from './types';

const words = (title: string, about?: string | null): string => [title, about?.trim()].filter(Boolean).join('\n\n');

export const moveTo = (lanes: readonly KanbanColumn[], status: string, to: (status: TodoStatus) => unknown): Choice => ({
	id: 'move-to',
	label: get(_)('thing_menu.move_to'),
	options: lanes.map((lane) => ({ id: lane.id, label: laneLabel(lane), checked: lane.id === status, run: () => to(lane.id) }))
});

/** A task of one's own Planner, or a project card that stands among them. */
export function taskThing(todo: Todo | ProjectTask, { open, readOnly = false }: { open: () => void; readOnly?: boolean }): Thing {
	const card = 'card' in todo;
	return {
		kind: card ? 'card' : 'task',
		title: todo.title,
		actions: () => ({
			open,
			...(card ? { href: cardLink(todo.card.channelId, todo.card.taskId) } : { newTab: ownTab('task', todo.id) }),
			copyText: words(todo.title, todo.description),
			...(card || readOnly ? {} : {
				choices: [moveTo(get(visibleKanbanColumns), todo.status, (status) => updateTodo(todo.id, { status, completedAt: completedAtFor(status, todo.completedAt) }))],
				remove: { label: get(_)('planner.delete_task'), asks: 'itself', run: async () => { if (await askDeleteTask(todo)) deleteTodo(todo.id); } }
			})
		})
	};
}

export const askDeleteTask = (todo: Todo): Promise<boolean> => {
	const t = get(_);
	return confirmAction({
		title: t('kan.del_task_title'),
		body: t('kan.del_task_body', { values: { title: todo.title } }),
		confirm: t('planner.delete_task'),
		danger: true
	});
};

/** What "Copy text" copies. The text of a finished card comes only then. */
export const cardText = (card: ListedCard) => isShort(card)
	? async () => words(card.title, (await wholeCard(card)).description)
	: words(card.title, card.description);

/** A shared card. `claim`, `move` and `archive` only where the board offers them. */
export function cardThing(card: ListedCard, { open, claim, move, archive }: {
	open: () => void;
	claim?: { label: string; run: () => unknown } | false;
	move?: Choice;
	archive?: () => unknown;
}): Thing {
	return {
		kind: 'card',
		title: card.title,
		actions: () => ({
			open,
			href: cardLink(card.channelId, card.taskId),
			copyText: cardText(card),
			own: claim ? [{ id: 'claim', label: claim.label, icon: 'check', onSelect: () => void claim.run() }] : [],
			choices: move ? [move] : [],
			remove: archive ? archiving(card.title, archive) : undefined
		})
	};
}

export function archiving(title: string, run: () => unknown): Remove {
	const t = get(_);
	return {
		label: t('spb.archive'),
		ask: { title: t('spb.archive_title', { values: { title } }), body: t('spb.archive_body'), confirm: t('spb.archive') },
		run
	};
}

/** A project of one's own Planner. */
export function projectThing(project: Project, { open, edit, addSub, remove }: {
	open: () => void; edit?: () => void; addSub?: () => void; remove?: () => unknown;
}): Thing {
	return {
		kind: 'project',
		title: project.name,
		actions: () => ({
			open,
			newTab: ownTab('project', project.id),
			edit,
			own: addSub ? [{ id: 'sub', label: get(_)('project_detail.add_subproject'), icon: 'plus', onSelect: addSub }] : [],
			remove: remove ? { label: get(_)('project_detail.delete_project'), asks: 'itself', run: remove } : undefined
		})
	};
}
