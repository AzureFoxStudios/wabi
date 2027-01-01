import { get } from 'svelte/store';
import { readSaid } from '$lib/commands/roomCommands';
import { composerEnhancementSettingsStore } from '$lib/composerEnhancements';
import { emojis } from '$lib/emoji-store';
import { filterOutgoing } from '$lib/outgoingFilter';
import { unicodeEmojiSettingsStore } from '$lib/unicodeEmojis';
import { processOutgoingText } from './messageSend';

/**
 * Typed words as they go out, the same for a message and for words sent with a file or a GIF: "/me" and
 * "/spoiler" said that way, capitals and emoji as set in Settings, and the chat filter over all of it.
 * Null when the filter keeps them back; the person has been told then, and their words stay where they are.
 */
export function outgoingWords(typed: string) {
	const said = readSaid(typed);
	const words = filterOutgoing(processOutgoingText(said?.words ?? typed.trim(), {
		writeUpperCaseEnabled: get(composerEnhancementSettingsStore).writeUpperCaseEnabled,
		unicodeEmojisEnabled: get(unicodeEmojiSettingsStore).enabled,
		emojis: get(emojis)
	}));
	if (words === null) return null;
	const dress = said?.dress ?? ((text: string) => text);
	return { words, dress, text: dress(words), spoiler: Boolean(said?.spoiler) };
}
