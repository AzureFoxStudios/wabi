/**
 * What a project decided, and what moved in it since somebody last looked: the shapes the server
 * sends, the requests, and where each person left off. Nothing here decides who may agree to what;
 * the server does.
 */
import { getAuthToken, getStoredDbUserId } from '$lib/authSession';
import { fetchChannel } from '$lib/api/channelAccess';
import { getServerUrl } from '$lib/serverUrl';
import { idOf, sameWords, sendChange, sendNew, TakenBack, WorkflowError } from './projectRefusal';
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

export { WorkflowError } from './projectRefusal';
/** The account whose words these are. */
export const myId = (): number | null => getStoredDbUserId(getServerUrl());

export async function ask<T>(channelId: string, path: string, body?: unknown, method = body === undefined ? 'GET' : 'POST'): Promise<T> {
	const token = getAuthToken();
	const response = await fetchChannel(channelId, `${getServerUrl()}/api/projects/${encodeURIComponent(channelId)}/${path}`, {
		method,
		headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
		...(body === undefined ? {} : { body: JSON.stringify(body) })
	});
	if (!response.ok) throw new WorkflowError(response.status, await response.json().catch(() => null));
	return response.json() as Promise<T>;
}

export const fetchBriefing = (channelId: string, sinceMicros: number) => ask<Briefing>(channelId, `briefing?sinceMicros=${Math.max(0, Math.floor(sinceMicros))}`);
export const fetchDecisions = async (channelId: string) => (await ask<{ decisions: Decision[] }>(channelId, 'decisions')).decisions;
export const fetchMembers = async (channelId: string) => (await ask<{ members: ProjectMember[] }>(channelId, 'members')).members;
/** What became of a decision sent under this number: newer words may have taken its place already. */
export const decisionNow = async (channelId: string, operationId: string): Promise<Decision | undefined> => {
	const all = await fetchDecisions(channelId);
	let there = all.find((row) => row.decisionId === idOf('decision', operationId));
	while (there?.replacedByDecisionId) there = all.find((row) => row.decisionId === there!.replacedByDecisionId);
	return there;
};
export const decisionHolds = (row: Decision, sent: Omit<NewDecision, 'operationId'>): boolean =>
	sameWords([row.question, row.answer, row.reason, row.source], [sent.question, sent.answer, sent.reason, sent.source]) && (!sent.approve || row.state !== 'suggested');
export const saveDecision = (channelId: string, decision: NewDecision, correct = true): Promise<Decision> => sendNew(
	correct,
	async () => {
		const row = await ask<Decision>(channelId, 'decisions', decision);
		// It was only suggested when it arrived the first time. The server looks at the words alone.
		if (decision.approve && row.state === 'suggested') throw new WorkflowError(409, { error: 'This operationId was used for a suggestion' });
		return row;
	},
	() => decisionNow(channelId, decision.operationId),
	(there) => decisionHolds(there, decision),
	async (there) => {
		const agreed = there.state === 'approved';
		if (there.suggestedByUserId !== myId() || (agreed ? there.decidedByUserId !== myId() : there.state !== 'suggested')) return null;
		const { answersCard: _answered, replacesDecisionId: _replaced, ...newer } = decision;
		if (agreed) {
			// A suggestion leaves the agreed one as it is, so an earlier try that got no answer is found here only.
			const again = (await fetchDecisions(channelId)).find((row) => row.replacesDecisionId === there.decisionId && row.suggestedByUserId === myId() && decisionHolds(row, decision));
			if (again) return again;
			return ask<Decision>(channelId, 'decisions', { ...newer, operationId: crypto.randomUUID(), replacesDecisionId: there.decisionId });
		}
		// Only suggested so far: the first idea goes, and the newer one is sent as it stands.
		await reviewDecision(channelId, there, false);
		throw new TakenBack();
	}
);
export const reviewDecision = (channelId: string, row: Decision, approve: boolean, note = ''): Promise<Decision> => sendChange(
	() => ask<Decision>(channelId, `decisions/${encodeURIComponent(row.decisionId)}/review`, { expectedRevision: row.revision, approve, note }),
	async () => (await fetchDecisions(channelId)).find((one) => one.decisionId === row.decisionId),
	(now) => now.decidedByUserId === myId() && now.state === (approve ? 'approved' : 'declined')
);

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
