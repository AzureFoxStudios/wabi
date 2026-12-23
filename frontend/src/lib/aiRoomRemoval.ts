/**
 * "Remove this AI from the room" in the message menu, for staff. Whether it is offered is the
 * server's own answer for this person and this AI (`canRemove`, asked with the same rule as the
 * removal). It can change before the click, so a refusal is shown in the server's words.
 */
import { accountOf, type RoomAiAccounts } from './roomAiAccounts';

export type AiRemoval = { botUserId: number; name: string };
export type RemovalAnswer = { key: string; reason?: string; error: boolean };
type Request = { server: string; token: string; fetch?: typeof fetch };

export function offeredRemoval(list: RoomAiAccounts | undefined, message: { userId?: string; isBot?: boolean } | null): AiRemoval | null {
	const account = message ? accountOf(list, message.userId) : undefined;
	return account?.canRemove ? { botUserId: account.id, name: account.name } : null;
}

export async function removeAiFromRoom(request: Request, removal: AiRemoval, channelId: string, reason: string): Promise<RemovalAnswer> {
	let response: Response;
	try {
		response = await (request.fetch ?? fetch)(`${request.server}/api/server-center/ai-accounts/${removal.botUserId}/remove-from-room`, {
			method: 'POST',
			headers: { Authorization: `Bearer ${request.token}`, 'Content-Type': 'application/json' },
			body: JSON.stringify({ channelId, reason })
		});
	} catch {
		return { key: 'room_ai.remove_unsure', error: true };
	}
	const body = (await response.json().catch(() => null)) as { removed?: unknown; error?: unknown; type?: unknown } | null;
	if (response.ok) return { key: body?.removed === false ? 'room_ai.remove_gone' : 'room_ai.removed', error: false };
	// A clear "no" is a 4xx, or 503 in Wabi's own words. Anything else may have come after it was done.
	if (response.status >= 500 && !(response.status === 503 && typeof body?.type === 'string')) return { key: 'room_ai.remove_unsure', error: true };
	return typeof body?.error === 'string' && body.error
		? { key: 'room_ai.remove_refused', reason: body.error, error: true }
		: { key: 'room_ai.remove_failed', error: true };
}
