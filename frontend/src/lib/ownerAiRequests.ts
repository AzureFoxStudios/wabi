/**
 * Members' own AIs as the server owner sees and decides them (`/api/bot/member-ai/…`). The server
 * decides everything; a state it did not clearly say is a problem to show, never "no requests".
 */
import { nameMarks, revealHidden } from './nameMarks';

export type AiRequestStatus = 'open' | 'approved' | 'denied' | 'retired';
export type OwnerAiRequest = {
	requestId: string; username: string; note: string; status: AiRequestStatus;
	memberUserId: number; memberName: string | null; memberInGoodStanding: boolean; keptByMember: number;
	botUserId: number | null; pausedByKeeper: boolean; pausedByOwner: boolean;
	/** Its key was switched off elsewhere; a member's AI is given no new one. */
	switchedOff: boolean;
	/** The account of the member's own computer, which the owner is not asked about again. */
	computer: boolean;
	/** Microseconds. */
	createdAt: number;
};
/** `old`: this server cannot do it yet. `unreadable`: its file is damaged. `error`: nobody knows. */
export type OwnerAiList = { view: 'ready'; requests: OwnerAiRequest[] } | { view: 'unreadable' | 'old' | 'error' };

type Place = { server: string; token: string; fetch?: typeof fetch };
const fields = (value: unknown): Record<string, unknown> => (value && typeof value === 'object' ? (value as Record<string, unknown>) : {});
const STATUSES = ['open', 'approved', 'denied', 'retired'];

/** Null when any line is not understood: a list with holes would hide a request. */
export function readOwnerAiRequests(body: unknown): OwnerAiRequest[] | null {
	const rows = fields(body).requests;
	if (!Array.isArray(rows)) return null;
	const out: OwnerAiRequest[] = [];
	for (const row of rows.map(fields)) {
		const whole = typeof row.requestId === 'string' && typeof row.username === 'string' && STATUSES.includes(String(row.status)) && typeof row.memberUserId === 'number';
		const hasAi = row.status === 'approved' || row.status === 'retired';
		if (!whole || (hasAi && typeof row.botUserId !== 'number')) return null;
		out.push({
			requestId: row.requestId as string, username: row.username as string, note: typeof row.note === 'string' ? row.note : '',
			status: row.status as AiRequestStatus, memberUserId: row.memberUserId as number,
			memberName: typeof row.memberName === 'string' && row.memberName ? row.memberName : null,
			memberInGoodStanding: row.memberInGoodStanding === true, keptByMember: typeof row.keptByMember === 'number' ? row.keptByMember : 0,
			botUserId: typeof row.botUserId === 'number' ? row.botUserId : null,
			pausedByKeeper: row.pausedByKeeper === true, pausedByOwner: row.pausedByOwner === true,
			switchedOff: row.switchedOff === true,
			computer: row.computer === true,
			createdAt: typeof row.createdAt === 'number' ? row.createdAt : 0
		});
	}
	return out;
}

export type OwnerAiRow = OwnerAiRequest & {
	shownName: string; shownMember: string | null; shownNote: string;
	marks: ReturnType<typeof nameMarks>;
	/** The pause this owner sets and lifts: the keeper's one for their own AI. */
	paused: boolean;
	/** Somebody else's pause, which this owner cannot lift. */
	pausedByOther: boolean;
};

export function ownerAiRow(request: OwnerAiRequest, ownerId: number | null): OwnerAiRow {
	const own = request.memberUserId === ownerId;
	return {
		...request,
		shownName: revealHidden(request.username),
		shownMember: request.memberName === null ? null : revealHidden(request.memberName),
		// Line breaks in a note are meant.
		shownNote: request.note.split(/\r?\n/).map((line) => revealHidden(line.replaceAll('\t', ' '))).join('\n'),
		marks: nameMarks(request.username),
		paused: own ? request.pausedByKeeper : request.pausedByOwner,
		pausedByOther: !own && request.pausedByKeeper
	};
}

/** Waiting ones first, oldest first; then the AIs; then what is over, newest first. */
export function groupRequests(rows: OwnerAiRow[]): { open: OwnerAiRow[]; kept: OwnerAiRow[]; over: OwnerAiRow[] } {
	return {
		open: rows.filter((row) => row.status === 'open'),
		kept: rows.filter((row) => row.status === 'approved'),
		over: rows.filter((row) => row.status === 'denied' || row.status === 'retired').reverse()
	};
}

const headers = (place: Place) => ({ Authorization: `Bearer ${place.token}`, 'Content-Type': 'application/json' });

export async function loadOwnerAiRequests(place: Place): Promise<OwnerAiList> {
	try {
		const response = await (place.fetch ?? fetch)(`${place.server}/api/bot/member-ai/requests`, { headers: headers(place), signal: AbortSignal.timeout(30_000) });
		const body = await response.json().catch(() => null);
		if (response.ok) {
			const requests = readOwnerAiRequests(body);
			return requests ? { view: 'ready', requests } : { view: 'error' };
		}
		// A proxy in front of a server that is down also says 503, and any 404 of Wabi's own has a type.
		const own = typeof fields(body).type === 'string';
		if (response.status === 503 && own) return { view: 'unreadable' };
		return { view: response.status === 404 && !own ? 'old' : 'error' };
	} catch {
		return { view: 'error' };
	}
}

export type OwnerAiAction =
	| { kind: 'approve'; requestId: string }
	/** `reason` is for the member who asked. */
	| { kind: 'deny'; requestId: string; reason?: string }
	| { kind: 'pause' | 'resume' | 'retire'; botUserId: number };
/** Letting something start again asks for the password; taking away does not. */
export const asksPassword = (kind: OwnerAiAction['kind']): boolean => kind === 'approve' || kind === 'resume';

/** `password`: ask for it again and try once more. `reason`: the server's or the wait's own sentence. */
export type OwnerAiAnswer =
	| { outcome: 'done'; note: 'unsaved' | null; botUserId: number | null }
	| { outcome: 'password'; key: string; reason?: string }
	| { outcome: 'refused' | 'failed'; key: string; reason?: string };

export type OwnerAiDeps = {
	stepup: (server: string, token: string, password: string) => Promise<string>;
	fetch?: typeof fetch;
};

export async function decideOwnerAi(place: Place, action: OwnerAiAction, password: string | null, deps: OwnerAiDeps): Promise<OwnerAiAnswer> {
	let proof: string | null = null;
	if (asksPassword(action.kind)) {
		if (!password) return { outcome: 'password', key: 'member_ai.password_needed' };
		try {
			proof = await deps.stepup(place.server, place.token, password);
		} catch (error) {
			const failure = fields(error);
			if (failure.passwordWait === true && error instanceof Error) return { outcome: 'password', key: 'member_ai.refused', reason: error.message };
			// The server also says 401 when the sign-in has ended; then no password helps.
			if (failure.status === 401) return error instanceof Error && /invalid password/i.test(error.message)
				? { outcome: 'password', key: 'member_ai.password_wrong' }
				: { outcome: 'failed', key: 'member_ai.signed_out' };
			return { outcome: 'failed', key: 'member_ai.not_sent' };
		}
	}
	const reasonGiven = action.kind === 'deny' ? action.reason?.trim() : '';
	const [path, body] = 'requestId' in action
		// An older server knows no reason, so none is sent when there is none.
		? [action.kind, { requestId: action.requestId, ...(reasonGiven ? { reason: reasonGiven } : {}) }]
		: action.kind === 'retire' ? ['retire', { botUserId: action.botUserId }] : ['pause', { botUserId: action.botUserId, paused: action.kind === 'pause' }];
	let response: Response;
	try {
		response = await (deps.fetch ?? fetch)(`${place.server}/api/bot/member-ai/${path}`, {
			method: 'POST', headers: { ...headers(place), ...(proof ? { 'X-Stepup-Token': proof } : {}) }, body: JSON.stringify(body)
		});
	} catch {
		// It was sent; nobody knows what became of it.
		return { outcome: 'failed', key: 'member_ai.unsure' };
	}
	const answer = fields(await response.json().catch(() => null));
	if (response.ok) {
		const unsaved = answer.saved === false || (action.kind === 'retire' && answer.retired !== true);
		return { outcome: 'done', note: unsaved ? 'unsaved' : null, botUserId: typeof answer.botUserId === 'number' ? answer.botUserId : null };
	}
	const reason = typeof answer.error === 'string' && answer.error ? answer.error : undefined;
	if (response.status === 401 && proof) return { outcome: 'password', key: 'member_ai.password_again' };
	// 503 is a clear "no"; any other failure on the way may have come after a part was done.
	if (response.status >= 500 && !(response.status === 503 && typeof answer.type === 'string')) return { outcome: 'failed', key: 'member_ai.unsure' };
	return { outcome: 'refused', key: reason ? 'member_ai.refused' : 'member_ai.failed', reason };
}
