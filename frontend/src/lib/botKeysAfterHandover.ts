/**
 * After a server changed hands: the bots whose key the former owner may still have
 * (`/api/bot/keys-after-handover`). The server works the list out and only its owner gets it.
 */
export type OldBotKey = { id: number; name: string };
/** `old`: this server does not know the question. */
export type OldBotKeys = { view: 'ready'; bots: OldBotKey[] } | { view: 'unreadable' | 'old' | 'error' };
export type Place = { server: string; token: string; fetch?: typeof fetch };

const fields = (value: unknown): Record<string, unknown> => (value && typeof value === 'object' ? (value as Record<string, unknown>) : {});
const send = (place: Place, path: string, body?: unknown, proof?: string) => (place.fetch ?? fetch)(`${place.server}/api/bot/${path}`, {
	method: body === undefined ? 'GET' : 'POST',
	headers: { Authorization: `Bearer ${place.token}`, 'Content-Type': 'application/json', ...(proof ? { 'X-Stepup-Token': proof } : {}) },
	body: body === undefined ? undefined : JSON.stringify(body)
});

export async function loadOldBotKeys(place: Place): Promise<OldBotKeys> {
	try {
		const response = await send(place, 'keys-after-handover');
		const body = fields(await response.json().catch(() => null));
		if (!response.ok) {
			const own = typeof body.type === 'string';
			return { view: response.status === 503 && own ? 'unreadable' : response.status === 404 && !own ? 'old' : 'error' };
		}
		if (!Array.isArray(body.bots)) return { view: 'error' };
		const bots = body.bots.map(fields).map((bot) => ({ id: bot.botUserId, name: bot.username }));
		// A list with holes would hide a bot.
		return bots.every((bot): bot is OldBotKey => typeof bot.id === 'number' && typeof bot.name === 'string') ? { view: 'ready', bots } : { view: 'error' };
	} catch {
		return { view: 'error' };
	}
}

/** True when the server noted it. */
export async function knowOldBotKeys(place: Place): Promise<boolean> {
	return send(place, 'keys-after-handover/known', {}).then((response) => response.ok, () => false);
}

export type Renewed = { outcome: 'done'; key: string } | { outcome: 'password' | 'failed'; text: string; reason?: string };

/** A new key for this bot. The old one stops at once. `text` is a key of the language files. */
export async function renewBotKey(place: Place, bot: number, password: string, stepup: (server: string, token: string, password: string) => Promise<string>): Promise<Renewed> {
	let proof: string;
	try {
		proof = await stepup(place.server, place.token, password);
	} catch (error) {
		const failure = fields(error);
		if (failure.passwordWait === true && error instanceof Error) return { outcome: 'password', text: 'bot_keys.refused', reason: error.message };
		return failure.status === 401 && error instanceof Error && /invalid password/i.test(error.message)
			? { outcome: 'password', text: 'bot_keys.password_wrong' }
			: { outcome: 'failed', text: 'bot_keys.not_sent' };
	}
	try {
		const response = await send(place, 'rotate', { botUserId: bot }, proof);
		const body = fields(await response.json().catch(() => null));
		if (response.ok && typeof body.botToken === 'string' && body.botToken) return { outcome: 'done', key: body.botToken };
		if (!response.ok && response.status < 500 && typeof body.error === 'string') return { outcome: 'failed', text: 'bot_keys.refused', reason: body.error };
	} catch { /* Sent; nobody knows what became of it. */ }
	return { outcome: 'failed', text: 'bot_keys.unsure' };
}
