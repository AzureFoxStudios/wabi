// The whiteboard of a call: that of the voice room, group or private chat the call is in, or none.
import type { CallSession } from './callSessionTypes';
import type { Channel, User } from './socket-types';
import { findExistingDmChannel } from './dmConversations';
import { getE2eeRoomStatus, storedE2eeRoomStatus, type E2eeRoomStatus } from './e2ee';

export type CallBoard =
	| { channelId: string }
	/** 'no-chat': no private chat with that person. The server keeps boards readable: 'encrypted' chats have none, and
	 *  'not-readable' is one where this person has not allowed that. */
	| { none: 'no-chat' | 'encrypted' | 'not-readable' | 'unknown' };

const ANSWER_MS = 12_000;

const refusal = (status: E2eeRoomStatus) => status.enabled ? 'encrypted'
	: status.pendingDefault || (status.serverReadableSelected && !status.serverReadableAllowedByMe) ? 'not-readable' : null;

/** To look at a board, a yes that this device knows is enough: the server decides anyway. A picture for it leaves this
 *  device readable, and the chat may have been encrypted since, so for that the server is asked. */
async function roomStatus(channelId: string, sends: boolean): Promise<E2eeRoomStatus> {
	const known = sends ? null : storedE2eeRoomStatus(channelId);
	if (known && !refusal(known)) return known;
	const noAnswer = new Promise<never>((_, reject) => { setTimeout(reject, ANSWER_MS, new Error('no answer')); });
	return Promise.race([getE2eeRoomStatus(channelId, !sends), noAnswer]);
}

/** `sends`: a picture is to go there. */
export async function boardOfCall(
	session: Pick<CallSession, 'id' | 'kind' | 'channelId'> | null | undefined,
	channels: Channel[],
	sends = false
): Promise<CallBoard> {
	if (!session) return { none: 'unknown' };
	if (session.kind === 'channel') return { channelId: session.channelId ?? session.id };
	const channelId = session.kind === 'group'
		? session.channelId ?? session.id
		: findExistingDmChannel(channels, { id: session.id.replace(/^direct:/, '') } as User)?.id;
	if (!channelId) return { none: 'no-chat' };
	try {
		const none = refusal(await roomStatus(channelId, sends));
		return none ? { none } : { channelId };
	} catch {
		return { none: 'unknown' };
	}
}
