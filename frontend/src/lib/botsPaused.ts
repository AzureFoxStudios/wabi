/**
 * The owner's "Pause all bots" switch (`bots_paused` policy), as the client sees it. The server
 * decides everything: this reads the state, counts what waits, and says it in words. Anything
 * unclear reads as paused, as on the server.
 */

export type BotsPaused = { paused: boolean; changedBy: number | null; changedAt: string | null };
export type Waiting = {
	queued: number; projects: number; blockedQueued: number; blockedProjects: number; running: number; cannotStart: number;
};
export type Line = { key: string; values?: Record<string, number> };
export type BotsPausedRequest = { server: string; token: string };

const POLICY = '/api/admin/policies/bots_paused';
const WAITING = '/api/admin/bots-paused/waiting';
const COUNTS = ['queued', 'projects', 'blockedQueued', 'blockedProjects', 'running', 'cannotStart'] as const;

const fields = (value: unknown): Record<string, unknown> => (value && typeof value === 'object' ? (value as Record<string, unknown>) : {});

/** Running only for a real `false`; a missing or odd value is paused. */
export function readBotsPaused(config: unknown): BotsPaused {
	const value = fields(config);
	return {
		paused: value.paused !== false,
		changedBy: typeof value.changedBy === 'number' && Number.isSafeInteger(value.changedBy) ? value.changedBy : null,
		changedAt: typeof value.changedAt === 'string' && value.changedAt ? value.changedAt : null
	};
}

/** Stopping never asks for the password; starting bots again always does. */
export function needsPassword(currentlyPaused: boolean, wantPaused: boolean): boolean {
	return currentlyPaused && !wantPaused;
}

/** The totals, or null when the answer is not six whole numbers. */
export function readWaiting(data: unknown): Waiting | null {
	const value = fields(data);
	if (!COUNTS.every((name) => Number.isSafeInteger(value[name]) && (value[name] as number) >= 0)) return null;
	return Object.fromEntries(COUNTS.map((name) => [name, value[name]])) as Waiting;
}

/** What the owner is told before bots start again. It says what can start, never that it will. */
export function resumeSummary(waiting: Waiting | null): Line[] {
	if (!waiting) return [{ key: 'bots_paused.waiting_unknown' }];
	const { queued, projects, blockedQueued, blockedProjects, running, cannotStart } = waiting;
	const lines: Line[] = [];
	if (queued > 0) lines.push({ key: 'bots_paused.resume_waiting', values: { queued, projects } });
	else lines.push({ key: 'bots_paused.resume_nothing_waiting' });
	if (blockedQueued > 0) lines.push({ key: 'bots_paused.resume_blocked', values: { blockedQueued, blockedProjects } });
	else if (running > 0) lines.push({ key: 'bots_paused.resume_running', values: { running } });
	if (cannotStart > 0) lines.push({ key: 'bots_paused.resume_cannot_start', values: { cannotStart } });
	return lines;
}

async function ask(request: BotsPausedRequest, path: string, init: RequestInit = {}): Promise<unknown> {
	const response = await fetch(`${request.server}${path}`, {
		...init,
		headers: { Authorization: `Bearer ${request.token}`, ...init.headers },
		signal: AbortSignal.timeout(20_000)
	});
	if (!response.ok) {
		// A proxy in front of a server that is down also says 503; only Wabi's own answer has this shape.
		const body = fields(await response.json().catch(() => null));
		throw Object.assign(new Error(`Request failed (${response.status})`), { status: response.status, own: body.success === false && typeof body.error === 'string' });
	}
	return response.json();
}

/** Null when the server says its settings file cannot be read: bots are paused then too. */
export async function loadBotsPaused(request: BotsPausedRequest): Promise<BotsPaused | null> {
	try {
		return readBotsPaused(fields(await ask(request, POLICY)).config);
	} catch (error) {
		const failure = error as { status?: unknown; own?: unknown };
		if (failure.status === 503 && failure.own === true) return null;
		throw error;
	}
}

/** The owner only; the server refuses everyone else. */
export async function loadWaiting(request: BotsPausedRequest): Promise<Waiting | null> {
	try {
		return readWaiting(await ask(request, WAITING));
	} catch {
		return null;
	}
}

/**
 * Saves the switch. A pause answers only after the bot work already under way has ended, or after
 * ten seconds, so it is given longer than other settings. False: something may still be finishing.
 */
export async function saveBotsPaused(request: BotsPausedRequest, paused: boolean, stepupToken?: string): Promise<{ settled: boolean }> {
	const answer = await ask(request, POLICY, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', ...(stepupToken ? { 'X-Stepup-Token': stepupToken } : {}) },
		body: JSON.stringify({ paused })
	});
	return { settled: fields(answer).inFlightSettled !== false };
}

/**
 * What to say when a pause or a resume failed. `again` keeps the password form open: the password
 * was wrong, or too many were tried and `text` already says how long to wait (see passwordWait.ts).
 * `sent` is whether the switch itself had been sent when it failed.
 */
export function resumeFailure(error: unknown, sent: boolean): { key: string; text?: string; again: boolean } {
	const failure = fields(error);
	if (failure.stage === 'stepup' && failure.status === 401) return { key: 'bots_paused.wrong_password', again: true };
	if (failure.passwordWait === true && error instanceof Error) return { key: 'bots_paused.refused', text: error.message, again: true };
	return { key: sent && typeof failure.status !== 'number' ? 'bots_paused.unsure' : 'bots_paused.refused', again: false };
}
