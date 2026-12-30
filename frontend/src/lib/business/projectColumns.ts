import { get } from 'svelte/store';
import { _ } from '$lib/i18n';
import type { KanbanColumn } from './types';

/** The lanes of a shared project board, in the reader's language. */
export function projectColumns(): KanbanColumn[] {
	const t = get(_);
	return [
		{ id: 'ideas', label: t('insights.status_ideas'), color: '#8b5cf6', visible: true },
		{ id: 'todo', label: t('project_schedule.to_do'), color: '#3b82f6', visible: true },
		{ id: 'in_progress', label: t('project_detail.figure_in_progress'), color: '#f59e0b', visible: true },
		{ id: 'done', label: t('login.wizard.step_done'), color: '#10b981', visible: true },
		{ id: 'scrapped', label: t('project_schedule.set_aside'), color: '#6b7280', visible: true }
	];
}
