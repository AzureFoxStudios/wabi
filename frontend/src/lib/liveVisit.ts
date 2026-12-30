/**
 * Going into a room set to Live, and out of it again (Chat.svelte). In between this device hears what is said there.
 * Before and after it asks for nothing and holds nothing: "Be here now. Nothing is saved."
 */
import { joinChannel } from './channelStore';
import { enterRoom, leaveRoom } from './historyRuns';
import { channelHasMoreHistory } from './messagePagination';
import { _letGoOfLiveRoom } from './messageStore';
import { _forgetPins } from './channelPins';

/** One view goes in. False when the server did not let this person in; they have been told why. */
export function goInto(channelId: string): Promise<boolean> {
	enterRoom(channelId);
	return joinChannel(channelId);
}

/** One view goes out. When it was the last one that was inside, what was said there goes too. */
export function goOutOf(channelId: string): void {
	if (!leaveRoom(channelId)) return;
	_letGoOfLiveRoom(channelId);
	_forgetPins(channelId);
	// The next visit waits for its own answer.
	channelHasMoreHistory.update(({ [channelId]: _gone, ...rest }) => rest);
}

/** The room is not live any more. The visit is over, and what was said stays on screen like in any other room. */
export function visitOver(channelId: string): void {
	leaveRoom(channelId);
}
