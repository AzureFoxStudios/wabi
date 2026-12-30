import { get } from 'svelte/store';
import { _ } from '$lib/i18n';
import { toast } from '$lib/toast';
import type { ProjectTask } from './projectCalendar';
import { finishProjectTask } from './projectDeadlines';

/** The checkbox of a project card in My Planner: done for the whole project, with Undo. A refusal unticks it. */
export async function tickProjectTask(task: ProjectTask, box: HTMLInputElement): Promise<void> {
	const t = get(_);
	const failed = () => toast(t('project_calendar.tick_failed', { values: { title: task.title } }), { tone: 'error' });
	try {
		const undo = await finishProjectTask(task);
		toast(t('project_calendar.ticked', { values: { title: task.title, project: task.projectName } }), {
			action: t('project_detail.undo'),
			onAction: () => { void undo().catch(failed); }
		});
	} catch {
		box.checked = false;
		failed();
	}
}
