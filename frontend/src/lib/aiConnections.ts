/**
 * Connecting an AI app to one Project, or to the whole server. The server names the connection,
 * makes its bot and keeps the bot's key; all that leaves this screen is an invitation with an
 * address and no secret. Which rooms a whole-server AI may use is saved like any bot's rooms,
 * by botRoomAccess.ts.
 */
import { saveBotRooms, type BotRoomDeps, type BotRoomSave } from './botRoomAccess';

export type AiApp = 'codex' | 'claude' | 'chatgpt' | 'other';
export const AI_APPS: { id: AiApp; name: string }[] = [
	{ id: 'codex', name: 'Codex' },
	{ id: 'claude', name: 'Claude' },
	{ id: 'chatgpt', name: 'ChatGPT' }
];
export const aiAppName = (app: string): string => AI_APPS.find((entry) => entry.id === app)?.name ?? 'AI';

export type AiConnection = {
	id: string;
	app: AiApp;
	url: string;
	botUserId?: number;
	/** What people type after an @ to call it; only for a whole-server connection. */
	botName?: string;
	people?: { name: string; app: string; since: number }[];
};

/** "Garden club" becomes "wabi-garden-club", so one AI app can hold several Projects. */
export function connectionLabel(project: string, url: string): string {
	const slug = project.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30).replace(/-+$/, '');
	// A name with no Latin letters still needs its own label, or the next Project replaces it.
	return `wabi-${slug || url.slice(-6)}`;
}

/**
 * One AI app can hold several Wabi servers, so a whole-server connection is named after its address,
 * and one with a name of its own after that too: the second would replace the first otherwise.
 */
export const serverSetupLine = (app: string, url: string, botName: string = app): string =>
	setupLine(app, botName.toLowerCase() === app ? new URL(url).host : `${botName} ${new URL(url).host}`, url);

/** What to run or paste. The address comes from the server, so it is quoted nowhere else. */
export function setupLine(app: string, project: string, url: string): string {
	if (app === 'codex') return `codex mcp add ${connectionLabel(project, url)} --url ${url}`;
	return url;
}

/** Claude and ChatGPT open an address from their own servers, so a private one cannot work. */
export function reachableFromTheWeb(url: string): boolean {
	return url.startsWith('https://') && !/^https:\/\/(localhost|127\.|10\.|192\.168\.|\[)/.test(url);
}

export type AiSetupDeps = {
	refresh: (origin: string) => Promise<boolean>;
	token: (origin: string) => string | null;
	stepup: (origin: string, accessToken: string, password: string) => Promise<string>;
	fetch: (url: string, init: RequestInit) => Promise<Response>;
};
export type AiSetupText = { password: string; signIn: string; setup: string };

type AiRequest = { origin: string; app: AiApp; password: string };

/** An expired sign-in is renewed first, and a refused one is never reported as a wrong password (question 11). */
async function prove(input: AiRequest, deps: AiSetupDeps, text: AiSetupText): Promise<{ token: string; proof: string }> {
	const refreshed = await deps.refresh(input.origin).catch(() => false);
	const token = deps.token(input.origin);
	if (!token) throw new Error(text.signIn);
	const proof = await deps.stepup(input.origin, token, input.password).catch((cause) => {
		if ((cause as { status?: unknown })?.status !== 401) throw cause;
		throw new Error(refreshed ? text.password : text.signIn);
	});
	return { token, proof };
}

async function send(origin: string, path: string, body: object, { token, proof }: { token: string; proof: string }, deps: AiSetupDeps, text: AiSetupText): Promise<AiConnection> {
	const response = await deps.fetch(`${origin}/api/ai-connections${path}`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'X-Stepup-Token': proof },
		body: JSON.stringify(body)
	});
	const data = await response.json().catch(() => null);
	if (!response.ok) throw new Error(response.status === 401 ? text.signIn : data?.error ?? text.setup);
	return data as AiConnection;
}

/** A connection for one Project: one password step-up, then one request. */
export async function createAiConnection(input: AiRequest & { channelId: string }, deps: AiSetupDeps, text: AiSetupText): Promise<AiConnection> {
	const proven = await prove(input, deps, text);
	return send(input.origin, '', { channelId: input.channelId, app: input.app, origin: input.origin }, proven, deps, text);
}

/**
 * A connection for the whole server, and then the rooms the owner ticked for it. The one typed
 * password covers both. `rooms` is null when none were ticked or the connection is no longer
 * wanted; otherwise it says what the server really saved.
 */
export async function createServerAiConnection(
	input: AiRequest & { name?: string; rooms: string[]; isCurrent: () => boolean },
	deps: AiSetupDeps & Pick<BotRoomDeps, 'wait' | 'now'>,
	text: AiSetupText
): Promise<{ connection: AiConnection; rooms: BotRoomSave | null }> {
	const proven = await prove(input, deps, text);
	const connection = await send(input.origin, '/server', { app: input.app, origin: input.origin, ...(input.name ? { name: input.name } : {}) }, proven, deps, text);
	if (!connection.botUserId || !input.rooms.length || !input.isCurrent()) return { connection, rooms: null };
	const rooms = await saveBotRooms(
		{ origin: input.origin, botUserId: connection.botUserId, isCurrent: input.isCurrent, add: input.rooms, remove: [], password: '' },
		{ ...deps, stepup: async () => proven.proof }
	);
	return { connection, rooms };
}

/** Kinds of channel an AI's tools have something to do in. */
export const aiCanUse = (type: string): boolean => !['category', 'voice', 'stage', 'reception'].includes(type);

/** The names of the AIs connected to the whole server, for the owner; none when that cannot be read. */
export async function connectedServerAis(origin: string, token: string | null, get: typeof fetch = fetch): Promise<string[]> {
	try {
		const response = await get(`${origin}/api/ai-connections/server`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15_000) });
		const rows: AiConnection[] = response.ok ? (await response.json()).connections : [];
		return rows.map((row) => row.botName ?? aiAppName(row.app));
	} catch { return []; }
}
