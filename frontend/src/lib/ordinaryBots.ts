/** Making an ordinary bot or an address that posts, from Server Center. */
import type { BotRoomDeps } from './botRoomAccess';

type Place = { origin: string; isCurrent: () => boolean };

async function prove(place: Place, password: string, deps: BotRoomDeps): Promise<{ token: string; proof: string }> {
	await deps.refresh(place.origin).catch(() => false);
	const token = deps.token(place.origin);
	if (!token) throw new Error('sign-in');
	const proof = await deps.stepup(place.origin, token, password);
	return { token, proof };
}

async function post(place: Place, path: string, body: object, password: string | null, deps: BotRoomDeps): Promise<Record<string, unknown>> {
	const headers: Record<string, string> = { 'Content-Type': 'application/json' };
	if (password !== null) {
		const { token, proof } = await prove(place, password, deps);
		headers.Authorization = `Bearer ${token}`;
		headers['X-Stepup-Token'] = proof;
	} else {
		await deps.refresh(place.origin).catch(() => false);
		headers.Authorization = `Bearer ${deps.token(place.origin) ?? ''}`;
	}
	const response = await deps.fetch(`${place.origin}${path}`, { method: 'POST', headers, body: JSON.stringify(body) });
	const answer = await response.json().catch(() => ({}));
	if (!place.isCurrent()) throw new Error('stopped');
	if (!response.ok) throw new Error(typeof answer.error === 'string' ? answer.error : 'failed');
	return answer;
}

export async function makeBot(place: Place, name: string, password: string, deps: BotRoomDeps) {
	return post(place, '/api/bot/create', { username: name }, password, deps) as Promise<{ botUserId: number; botToken: string; username: string }>;
}

export async function setBotPicture(place: Place, botUserId: number, picture: string, deps: BotRoomDeps) {
	return post(place, '/api/bot/picture', { botUserId, picture }, null, deps);
}

export async function makeAddress(place: Place, name: string, channelId: string, picture: string | null, password: string, deps: BotRoomDeps) {
	return post(place, '/api/bot/addresses', { username: name, channelId, ...(picture ? { picture } : {}) }, password, deps) as Promise<{ botUserId: number; address: string; github: string }>;
}

export async function tryAddress(place: Place, botUserId: number, deps: BotRoomDeps) {
	return post(place, '/api/bot/addresses/try', { botUserId }, null, deps);
}

export async function renewAddress(place: Place, botUserId: number, password: string, deps: BotRoomDeps) {
	return post(place, '/api/bot/addresses/renew', { botUserId }, password, deps) as Promise<{ address: string; github: string }>;
}

export async function botHere(place: Place, botUserId: number, deps: BotRoomDeps): Promise<boolean> {
	await deps.refresh(place.origin).catch(() => false);
	const token = deps.token(place.origin);
	if (!token) return false;
	const response = await deps.fetch(`${place.origin}/api/bot/ais`, { headers: { Authorization: `Bearer ${token}` } });
	const body = await response.json().catch(() => null);
	const row = Array.isArray(body?.ais) ? body.ais.find((ai: { botUserId?: number }) => ai.botUserId === botUserId) : null;
	return typeof row?.lastUsedAt === 'number';
}
