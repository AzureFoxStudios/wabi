/**
 * The timeouts of a member as staff above them see them on the profile, and ending them. The
 * server decides who may do what; this mirrors its rank rule only to not show a card in vain.
 */
import { voiceModeratorOutranks } from './voiceModerationRank';

export type MemberTimeout = {
	/** ISO time; null for one that lasts until staff end it. */
	until: string | null;
	source: 'report' | 'no_report';
	reason: string | null;
};
export type MemberTimeoutsAnswer =
	| { state: 'ready'; entries: MemberTimeout[]; canLift: boolean }
	/** This viewer may not see them: no card, no error. */
	| { state: 'hidden' }
	| { state: 'error' };

export function canSeeMemberTimeouts(view: {
	viewerRole: string | null | undefined;
	viewerAccountId: number | null | undefined;
	targetAccountId: number | null | undefined;
	targetRole: string | null | undefined;
	targetRoles: readonly string[] | null | undefined;
	adminsOnAdmins: boolean;
}): boolean {
	const viewer = view.viewerRole?.toLowerCase();
	if (viewer !== 'owner' && viewer !== 'admin' && viewer !== 'mod') return false;
	if (view.targetAccountId == null || view.targetAccountId === view.viewerAccountId) return false;
	if (view.targetRole === 'owner') return false;
	// The profile's own test for an admin.
	const target = view.targetRole === 'admin' || view.targetRoles?.includes('admin') ? 'admin' : view.targetRole;
	return voiceModeratorOutranks(viewer, target ?? 'member', view.adminsOnAdmins);
}

/** Reads the server's answer strictly; an unknown shape is an error, never "no timeout". */
export function readMemberTimeouts(json: unknown, now: number): MemberTimeoutsAnswer {
	const body = json as { timeouts?: unknown; canLift?: unknown } | null;
	if (!body || !Array.isArray(body.timeouts) || typeof body.canLift !== 'boolean') return { state: 'error' };
	const entries: MemberTimeout[] = [];
	for (const row of body.timeouts as Array<Record<string, unknown> | null>) {
		if (row?.source !== 'report' && row?.source !== 'no_report') return { state: 'error' };
		const end = typeof row.until === 'string' ? Date.parse(row.until) : null;
		if (row.until !== null && (end === null || !Number.isFinite(end) || end <= now)) continue;
		entries.push({
			until: row.until as string | null,
			source: row.source,
			reason: row.source === 'report' && typeof row.reason === 'string' ? row.reason : null
		});
	}
	return { state: 'ready', entries, canLift: body.canLift };
}

const MAX_REASONS = 2;
const MAX_REASON_LENGTH = 120;

/** What the card says about the timeouts running at `now`; null when there is none. */
export function summarizeTimeouts(entries: readonly MemberTimeout[], now: number) {
	const active = entries.filter((entry) => entry.until === null || Date.parse(entry.until) > now);
	if (active.length === 0) return null;
	const reasons = [...new Set(active.map((entry) => entry.reason?.trim()).filter((reason): reason is string => Boolean(reason)))];
	return {
		count: active.length,
		/** The end of the last one; null when one of them has no end. */
		lastUntil: active.some((entry) => entry.until === null) ? null : Math.max(...active.map((entry) => Date.parse(entry.until!))),
		hasReport: active.some((entry) => entry.source === 'report'),
		hasNoReport: active.some((entry) => entry.source === 'no_report'),
		reasons: reasons.slice(0, MAX_REASONS).map((full) => {
			const letters = [...full];
			return { full, short: letters.length > MAX_REASON_LENGTH ? `${letters.slice(0, MAX_REASON_LENGTH).join('')}…` : full };
		}),
		moreReasons: Math.max(0, reasons.length - MAX_REASONS)
	};
}

export type LiftOutcome = { kind: 'done'; count: number } | { kind: 'none' | 'refused' | 'gone' | 'unconfirmed' };

/** One plain outcome per answer; `status` null when none came. Never the server's own words. */
export function liftOutcome(status: number | null, body: unknown): LiftOutcome {
	if (status === 403) return { kind: 'refused' };
	if (status === 404) return { kind: 'gone' };
	const count = (body as { liftedCount?: unknown } | null)?.liftedCount;
	if (status !== 200 || typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) return { kind: 'unconfirmed' };
	return count === 0 ? { kind: 'none' } : { kind: 'done', count };
}

export type MemberTimeoutsScope = { server: string; accountId: number; targetId: number };
export type MemberTimeoutsRequest = (scope: MemberTimeoutsScope, path: string, method: 'GET' | 'POST') => Promise<{ status: number; body: unknown }>;

/** Loads and ends timeouts; an answer for a server, account or member no longer shown is null. */
export function createMemberTimeoutsLoader(request: MemberTimeoutsRequest) {
	let current = '';
	const keyOf = (scope: MemberTimeoutsScope) => `${scope.server}|${scope.accountId}|${scope.targetId}`;
	const path = (scope: MemberTimeoutsScope) => `/api/server-center/members/${scope.targetId}/timeouts`;
	return {
		async load(scope: MemberTimeoutsScope): Promise<MemberTimeoutsAnswer | null> {
			const key = (current = keyOf(scope));
			let answer: MemberTimeoutsAnswer = { state: 'error' };
			try {
				const { status, body } = await request(scope, path(scope), 'GET');
				if (status === 403) answer = { state: 'hidden' };
				else if (status === 200) answer = readMemberTimeouts(body, Date.now());
			} catch {
				// No answer: an error with a retry.
			}
			return key === current ? answer : null;
		},
		async lift(scope: MemberTimeoutsScope): Promise<LiftOutcome | null> {
			const key = keyOf(scope);
			let outcome: LiftOutcome = { kind: 'unconfirmed' };
			try {
				const { status, body } = await request(scope, `${path(scope)}/lift`, 'POST');
				outcome = liftOutcome(status, body);
			} catch {
				// It may have worked: the card reads the current state again.
			}
			return key === current ? outcome : null;
		},
		forget(): void {
			current = '';
		}
	};
}
