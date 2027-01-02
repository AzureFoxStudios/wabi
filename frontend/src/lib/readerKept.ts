import type { Channel } from '$lib/socket-types';
import type { KeepReason } from '$lib/privacy/contentEgress';
import type { ReaderKept } from '$lib/readerWorkspace';
import { roomContentKeepReason } from '$lib/dm/dmE2eeState';

/**
 * Why a text in the Reader may not go anywhere the server can read, right now.
 * What was encrypted once stays here for good. The other reasons can be over: Wabi was still asking, or the room was
 * waiting for encryption and everybody chose without. A room that isn't in the list can't be asked, so the old reason stands.
 * `revision` is `$e2eeStatusRevision`, so that whoever shows this looks again when an answer comes.
 */
export function keptNow(origin: ReaderKept | null, channels: readonly Pick<Channel, 'id' | 'type'>[], revision?: number): KeepReason | null {
	if (!origin || origin.reason === 'encrypted-message' || origin.reason === 'experimental-encryption') return origin?.reason ?? null;
	const room = channels.find((channel) => channel.id === origin.roomId);
	return room ? roomContentKeepReason(room.id, room.type, revision) : origin.reason;
}
