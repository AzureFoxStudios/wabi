/**
 * Connecting an AI app to one Project. The server names the connection, makes its bot and keeps
 * the bot's key; all that leaves this screen is an invitation with an address and no secret.
 */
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
	people?: { name: string; app: string; since: number }[];
};

/** "Garden club" becomes "wabi-garden-club", so one AI app can hold several Projects. */
export function connectionLabel(project: string, url: string): string {
	const slug = project.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30).replace(/-+$/, '');
	// A name with no Latin letters still needs its own label, or the next Project replaces it.
	return `wabi-${slug || url.slice(-6)}`;
}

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

/**
 * One password step-up, then one request. An expired sign-in is renewed first, and a refused
 * sign-in is never reported as a wrong password (question 11).
 */
export async function createAiConnection(
	input: { origin: string; channelId: string; app: AiApp; password: string },
	deps: AiSetupDeps,
	text: AiSetupText
): Promise<AiConnection> {
	const refreshed = await deps.refresh(input.origin).catch(() => false);
	const token = deps.token(input.origin);
	if (!token) throw new Error(text.signIn);
	const proof = await deps.stepup(input.origin, token, input.password).catch((cause) => {
		if ((cause as { status?: unknown })?.status !== 401) throw cause;
		throw new Error(refreshed ? text.password : text.signIn);
	});
	const response = await deps.fetch(`${input.origin}/api/ai-connections`, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'X-Stepup-Token': proof },
		body: JSON.stringify({ channelId: input.channelId, app: input.app, origin: input.origin })
	});
	const data = await response.json().catch(() => null);
	if (!response.ok) throw new Error(response.status === 401 ? text.signIn : data?.error ?? text.setup);
	return data as AiConnection;
}
