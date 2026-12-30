/**
 * Human spaces and AI spaces, as the client sees them. An "AI account" is a bot account. The
 * server decides and enforces everything here (`ai_spaces.rs`); these helpers only pick what to
 * show and what to warn about. Anything the server did not clearly say reads as unknown, never
 * as "AI space". A mark never changes what a person may do.
 */
export type SpaceMode = 'ai' | 'human';
/** What a room's own setting can be; '' follows the server (or the voice room it sits in). */
export type RoomChoice = '' | SpaceMode;
export type AiBot = { userId: number; username: string };

export type RoomAiSpace =
	| { state: 'unknown' | 'none' }
	| { state: 'unreadable'; adminsMayMark: boolean; bots: AiBot[] }
	| {
			state: 'ready';
			choice: RoomChoice;
			effective: SpaceMode;
			follows: SpaceMode;
			followsRoom: boolean;
			adminsMayMark: boolean;
			bots: AiBot[];
	  };

export type ServerAiSpaces =
	| { state: 'unknown' }
	| { state: 'unreadable'; adminsMayMark: boolean }
	| {
			state: 'ready';
			default: SpaceMode;
			adminsMayMark: boolean;
			rooms: Record<string, { choice: RoomChoice; effective: SpaceMode; followsServer: boolean }>;
	  };

type Translate = (key: string, options?: { values?: Record<string, string | number> }) => string;

const isMode = (value: unknown): value is SpaceMode => value === 'ai' || value === 'human';
const record = (value: unknown): Record<string, unknown> => (value && typeof value === 'object' ? (value as Record<string, unknown>) : {});

export function parseRoomAiSpace(value: unknown): RoomAiSpace {
	const body = record(value);
	if (typeof body.channelId !== 'string') return { state: 'unknown' };
	if (body.effective === null) return { state: 'none' };
	const adminsMayMark = body.adminsMayMark === true;
	const bots = (Array.isArray(body.bots) ? body.bots : [])
		.map(record)
		.filter((bot) => typeof bot.userId === 'number')
		.map((bot) => ({ userId: bot.userId as number, username: String(bot.username || bot.userId) }));
	if (body.unreadable === true) return { state: 'unreadable', adminsMayMark, bots };
	if (!isMode(body.effective) || !isMode(body.follows) || !(body.mode === null || isMode(body.mode))) return { state: 'unknown' };
	return {
		state: 'ready',
		choice: isMode(body.mode) ? body.mode : '',
		effective: body.effective,
		follows: body.follows,
		followsRoom: body.followsRoom === true,
		adminsMayMark,
		bots
	};
}

export function parseServerAiSpaces(value: unknown): ServerAiSpaces {
	const body = record(value);
	const adminsMayMark = body.adminsMayMark === true;
	if (body.unreadable === true) return { state: 'unreadable', adminsMayMark };
	if (!isMode(body.default)) return { state: 'unknown' };
	const rooms: Record<string, { choice: RoomChoice; effective: SpaceMode; followsServer: boolean }> = {};
	for (const [id, entry] of Object.entries(record(body.rooms))) {
		const room = record(entry);
		if (isMode(room.effective)) {
			rooms[id] = { choice: isMode(room.mode) ? room.mode : '', effective: room.effective, followsServer: room.followsServer === true };
		}
	}
	return { state: 'ready', default: body.default, adminsMayMark, rooms };
}

/** Only community rooms carry a mark: not conversations, folders or the Welcome room. */
export function canCarryMark(kind: string | null | undefined): boolean {
	return !['dm', 'group', 'category', 'reception'].includes(kind || 'text');
}

/** The owner always; an admin only while the server says so. The server checks the same. */
export function canMarkRooms(role: string | null | undefined, adminsMayMark: unknown): boolean {
	return role === 'owner' || (role === 'admin' && adminsMayMark === true);
}

export function spaceWord(t: Translate, mode: SpaceMode): string {
	return t(mode === 'human' ? 'ai_space.human' : 'ai_space.ai');
}

export function roomChoiceOptions(t: Translate, room: { follows: SpaceMode; followsRoom: boolean }): { value: RoomChoice; label: string }[] {
	return [
		{ value: '', label: t(room.followsRoom ? 'ai_space.follow_room' : 'ai_space.follow_server', { values: { mode: spaceWord(t, room.follows) } }) },
		{ value: 'human', label: spaceWord(t, 'human') },
		{ value: 'ai', label: spaceWord(t, 'ai') }
	];
}

export function effectiveChoice(choice: RoomChoice, follows: SpaceMode): SpaceMode {
	return choice || follows;
}

/** What a change does, shown before anything is saved. Null when nothing changes in effect. */
export function markWarning(t: Translate, from: SpaceMode, to: SpaceMode, bots: AiBot[]): string | null {
	if (from === to) return null;
	if (to === 'ai') return t('ai_space.warn_open');
	return bots.length
		? t('ai_space.warn_close_bots', { values: { names: bots.map((bot) => bot.username).join(', ') } })
		: t('ai_space.warn_close');
}

/** The header's words for a room, or null when there is nothing to say: that AIs may read along means nothing on a server without one. */
export function roomAiNotice(t: Translate, room: RoomAiSpace, anyAiHere: boolean): { short: string; body: string; bots: AiBot[]; shutOut: boolean } | null {
	if (room.state === 'unreadable') return { short: spaceWord(t, 'human'), body: t('ai_space.unreadable'), bots: room.bots, shutOut: true };
	if (room.state !== 'ready') return null;
	const human = room.effective === 'human';
	if (!human && !anyAiHere && !room.bots.length) return null;
	return { short: spaceWord(t, room.effective), body: t(human ? 'ai_space.human_body' : 'ai_space.ai_body'), bots: room.bots, shutOut: human };
}

/** Rooms a new server-wide choice changes. */
export function roomsChangedByDefault(spaces: ServerAiSpaces, next: SpaceMode): number {
	if (spaces.state !== 'ready' || spaces.default === next) return 0;
	return Object.values(spaces.rooms).filter((room) => room.followsServer).length;
}

export function canReset(role: string | null | undefined, state: string): boolean {
	return role === 'owner' && state === 'unreadable';
}

export type SaveStep = 'gate' | 'ai_space';

/**
 * The saves a settings dialog makes, in order. A change of what AI accounts may do is confirmed
 * before any request goes out; without that confirmation nothing at all is saved.
 */
export async function planSave(
	change: { gate: boolean; mark: boolean; warning: string | null },
	confirmFn: (warning: string) => Promise<boolean>
): Promise<SaveStep[] | null> {
	if (change.mark && change.warning && !(await confirmFn(change.warning))) return null;
	const steps: SaveStep[] = [];
	if (change.gate) steps.push('gate');
	if (change.mark) steps.push('ai_space');
	return steps;
}

/** Why a save failed, in words: the server's refusal, or that nobody can tell. */
export function saveProblem(t: Translate, error: unknown): string {
	const status = record(error).status;
	if (typeof status !== 'number') return t('ai_space.save_unknown');
	return error instanceof Error && error.message ? error.message : t('ai_space.save_failed');
}

export type AiSpaceRequest = { server: string; token: string; fetch?: typeof fetch };

async function call(request: AiSpaceRequest, path: string, init: RequestInit = {}): Promise<unknown> {
	const response = await (request.fetch ?? fetch)(`${request.server}/api/server-center${path}`, {
		...init,
		credentials: 'include',
		headers: { Authorization: `Bearer ${request.token}`, ...(init.body ? { 'Content-Type': 'application/json' } : {}) }
	});
	const body = await response.json().catch(() => ({}));
	if (!response.ok) {
		// The server's own words: it says why it refused.
		const error = record(body).error;
		throw Object.assign(new Error(typeof error === 'string' ? error : ''), { status: response.status });
	}
	return body;
}

export const loadRoomAiSpace = async (request: AiSpaceRequest, channelId: string): Promise<RoomAiSpace> =>
	parseRoomAiSpace(await call(request, `/ai-spaces/${encodeURIComponent(channelId)}`));

export const loadServerAiSpaces = async (request: AiSpaceRequest): Promise<ServerAiSpaces> =>
	parseServerAiSpaces(await call(request, '/ai-spaces'));

export async function saveRoomAiSpace(request: AiSpaceRequest, channelId: string, choice: RoomChoice): Promise<void> {
	await call(request, `/ai-spaces/${encodeURIComponent(channelId)}`, { method: 'PUT', body: JSON.stringify({ mode: choice || null }) });
}

export async function saveServerAiSpaceDefault(request: AiSpaceRequest, mode: SpaceMode): Promise<void> {
	await call(request, '/ai-spaces-default', { method: 'PUT', body: JSON.stringify({ mode }) });
}

export async function resetAiSpaces(request: AiSpaceRequest): Promise<void> {
	await call(request, '/ai-spaces/reset', { method: 'POST' });
}
