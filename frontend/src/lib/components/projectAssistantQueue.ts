/** Why a request of the Project Assistant does not move, in words for the people in the Project. */
type QueueRun = { status: string; checkpoint?: string; aiPaused?: boolean };

/** `botsPaused` also covers settings the server cannot read. An older server does not say it. */
export const readBotsPaused = (data: unknown): boolean => (data as { botsPaused?: unknown } | null)?.botsPaused === true;

export const projectHasRunning = (runs: QueueRun[]): boolean => runs.some((run) => run.status === 'running');

/** One run at a time works in a Project, so a run that is stuck as "running" holds up the others. */
export function runWaitNoteKey(run: QueueRun, botsPaused: boolean, hasRunning: boolean): string | null {
	if (run.status === 'queued') return hasRunning ? 'project_assistant.waiting_behind_running' : botsPaused ? 'project_assistant.waiting_bots_paused' : run.aiPaused === true ? 'project_assistant.waiting_ai_paused' : null;
	return run.status === 'running' && botsPaused ? 'project_assistant.running_bots_paused' : null;
}

export function bannerKey(botsPaused: boolean, readOnly: boolean): string | null {
	if (!botsPaused) return null;
	return readOnly ? 'project_assistant.bots_paused_banner_readonly' : 'project_assistant.bots_paused_banner';
}

/** The server's own notes on a stopped run (`bot_sponsor.rs`), in the reader's language. */
export function checkpointKey(run: QueueRun): string | null {
	if (run.status !== 'paused') return null;
	if (run.checkpoint?.startsWith('Waiting: the member who is marked')) return 'project_assistant.waiting_not_shared';
	if (run.checkpoint?.startsWith('Waiting: the person who asked')) return 'project_assistant.waiting_for_person';
	return run.checkpoint?.startsWith('Waiting: who pays for which bot') ? 'project_assistant.waiting_unreadable' : null;
}
