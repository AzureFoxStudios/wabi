/**
 * Going into a room set to Live, and out of it again (Chat.svelte). In between this device hears what is said there.
 * Before and after it asks for nothing and holds nothing: "Be here now. Nothing is saved."
 */
import { tick } from 'svelte';
import { get } from 'svelte/store';
import { _ } from './i18n';
import { joinChannel } from './channelStore';
import { enterRoom, insideRoom, leaveRoom } from './historyRuns';
import { _beginningUnknown } from './messagePagination';
import { _letGoOfLiveRoom } from './messageStore';
import { _forgetPins } from './channelPins';
import { keepOwnWords } from './composerDraftState';
import { clearMarkdownRenderCache } from './markdown';
import { clearAutoTranslationState } from './addons/translatorAuto';
import { closeReaderPost } from './readerWorkspace';
import { toast } from './toast';

/** One view goes in. False when the server did not let this person in; they have been told why. */
export function goInto(channelId: string): Promise<boolean> {
	enterRoom(channelId);
	return joinChannel(channelId, true);
}

/** One view goes out. True when it was the last one that was inside: then what was said there goes too. */
export function goOutOf(channelId: string): boolean {
	if (!leaveRoom(channelId)) return false;
	_letGoOfLiveRoom(channelId);
	_forgetPins(channelId);
	// The next visit waits for its own answer, and so does a view that can read back by now.
	_beginningUnknown(channelId);
	clearMarkdownRenderCache();
	clearAutoTranslationState();
	closeReaderPost(channelId);
	// The message field goes with its view, and only then has it saved what is in it.
	void tick().then(() => { if (!insideRoom(channelId)) keepOwnWords(channelId); });
	return true;
}

/**
 * The room is not live any more. The visit ends like any other: words that nobody keeps would stand under a line that
 * says how long the room keeps them. Then the room is asked for what it does keep.
 */
export function visitOver(channelId: string): void {
	if (goOutOf(channelId)) toast(get(_)('live.over'));
	void joinChannel(channelId);
}
