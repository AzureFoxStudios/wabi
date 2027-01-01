/**
 * What a project decided, and what moved in it since somebody last looked: the shapes the server
 * sends, the requests, and where each person left off. Nothing here decides who may agree to what;
 * the server does.
 */
import { getAuthToken } from '$lib/authSession';
import { fetchChannel } from '$lib/api/channelAccess';
import { getServerUrl } from '$lib/serverUrl';
import type { CardDecision, ProjectMember } from './sharedCards';

export type DecisionState = 'suggested' | 'approved' | 'declined' | 'replaced';
export interface Decision {
	decisionId: string;
	state: DecisionState;
	question: string;
	answer: string;
	reason: string;
	source: string;
	taskId: string | null;
	suggestedByUserId: number;
	suggestedByAi: boolean;
	createdAtMicros: number;
	decidedByUserId: number | null;
	decidedAtMicros: number | null;
	decidedNote: string;
	replacesDecisionId: string | null;
	replacedByDecisionId: string | null;
	updatedAtMicros: number;
	revision: number;
}

export interface CardLine {
	taskId: string; title: string; status: string; priority: string; revision: number;
	assigneeUserId: number | null; dueDateMillis: number | null; updatedAtMicros: number;
}
export type CardNews = 'created' | 'finished' | 'started' | 'set_aside' | 'archived' | 'reopened' | 'moved_back'
	| 'assigned' | 'let_go' | 'blocked' | 'unblocked' | 'asks' | 'answered' | 'order_changed' | 'edited';
export type HandoverState = 'offered' | 'accepted' | 'declined' | 'taken_back';
export interface ReviewLine {
	reviewId: string; title: string; kind: string; state: string; round: number; askedByUserId: number; askedByAi: boolean;
	taskId: string | null; updatedAtMicros: number; revision: number;
	/** What the work was taken over with; the state is `withdrawn` then. Null or missing otherwise. */
	wentInWith?: string | null;
}
export interface Part<T> { items: T[]; total: number }
export interface Briefing {
	sinceMicros: number;
	asOfMicros: number;
	questions: Part<CardLine & { decision: CardDecision }>;
	suggestions: Part<Decision>;
	ready: Part<CardLine & { yours: boolean; waitedForBy: string[] }>;
	heldUp: { waitForOtherCards: number; blocked: number; needADecision: number; heldByOthers: number };
	blocked: Part<CardLine & { blockedReason: string | null; waitsOn: CardLine[] }>;
	inProgress: Part<CardLine>;
	changes: Part<{ taskId: string; title: string; status: string; assigneeUserId: number | null; news: CardNews[]; byUserIds: number[]; atMicros: number }>;
	decided: Part<Decision>;
	reviews: Part<ReviewLine>;
	reviewed: Part<ReviewLine>;
	pages: Part<{ pageId: string; title: string; isNew: boolean; updatedAtMicros: number }>;
	threads: Part<{ threadId: string; title: string; isNew: boolean; newPosts: number; lastPostAtMicros: number }>;
}

export interface NewDecision {
	operationId: string;
	question: string;
	answer: string;
	reason: string;
	source: string;
	taskId?: string;
	replacesDecisionId?: string;
	approve: boolean;
	answersCard?: boolean;
}

/** A refused request: `status` tells the page which sentence to show. */
export class WorkflowError extends Error {
	constructor(readonly status: number) { super(`Project request failed (${status})`); }
}

export async function ask<T>(channelId: string, path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST'): Promise<T> {
	const token = getAuthToken();
	const response = await fetchChannel(channelId, `${getServerUrl()}/api/projects/${encodeURIComponent(channelId)}/${path}`, {
		method,
		headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
		...(body === undefined ? {} : { body: JSON.stringify(body) })
	});
	if (!response.ok) throw new WorkflowError(response.status);
	return response.json() as Promise<T>;
}

export const fetchBriefing = (channelId: string, sinceMicros: number) => ask<Briefing>(channelId, `briefing?sinceMicros=${Math.max(0, Math.floor(sinceMicros))}`);
export const fetchDecisions = async (channelId: string) => (await ask<{ decisions: Decision[] }>(channelId, 'decisions')).decisions;
export const fetchMembers = async (channelId: string) => (await ask<{ members: ProjectMember[] }>(channelId, 'members')).members;
export const saveDecision = (channelId: string, decision: NewDecision) => ask<Decision>(channelId, 'decisions', decision);
export const reviewDecision = (channelId: string, row: Decision, approve: boolean, note = '') =>
	ask<Decision>(channelId, `decisions/${encodeURIComponent(row.decisionId)}/review`, { expectedRevision: row.revision, approve, note });

/** The one address a source can open. Anything else is shown as the words it is. */
export function sourceLink(source: string): string | null {
	if (!/^https?:\/\/\S+$/i.test(source.trim())) return null;
	try { return new URL(source.trim()).href; } catch { return null; }
}

const DAY = 24 * 60 * 60 * 1000;
export const SPANS = { day: DAY, days3: 3 * DAY, week: 7 * DAY, month: 30 * DAY } as const;
/** Coming back within this time is still the same look. */
const SAME_LOOK = 30 * 60 * 1000;
type Look = { from: number; seen: number };
type StorageAccess = Pick<Storage, 'getItem' | 'setItem'>;

/**
 * Where this account left off in this project, kept on this device only. Opening the page again a few
 * minutes later must not empty it, so a look that is less than half an hour old goes on from the same
 * moment. `null` for a first visit, or when this device keeps nothing.
 */
export function lastLook(server: string, account: number, project: string, now: number, storage?: StorageAccess): number | null {
	const key = 'wabi.projectLook.v1.' + JSON.stringify([server, account, project]);
	try {
		const kept = storage ?? window.localStorage;
		let old: Look | null = null;
		try {
			const read = JSON.parse(kept.getItem(key) ?? 'null') as Look | null;
			if (read && Number.isFinite(read.from) && Number.isFinite(read.seen) && read.from <= read.seen && read.seen <= now) old = read;
		} catch { /* Damaged: as a first visit. */ }
		const from = old ? (now - old.seen < SAME_LOOK ? old.from : old.seen) : now;
		kept.setItem(key, JSON.stringify({ from, seen: now }));
		return old && from < now ? from : null;
	} catch { return null; }
}
