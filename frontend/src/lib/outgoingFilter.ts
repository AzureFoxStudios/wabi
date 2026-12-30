/**
 * The chat filter (Settings, Add-ons) over something the person is about to send. It runs on this
 * device and before anything is encrypted, so it works in every chat.
 */
import { get } from 'svelte/store';
import { _ } from '$lib/i18n';
import { applyChatFilter } from '$lib/chatEnhancements';
import { toast } from '$lib/toast';

/** The text as it may go out. Null, after telling the person why, when the filter keeps all of it back. */
export function filterOutgoing(text: string): string | null {
	const { hidden, text: kept, matchedTerms } = applyChatFilter(text, 'outgoing');
	if (!hidden) return kept;
	toast(get(_)('chat_composer.filter_blocked', { values: { words: matchedTerms.join(', ') } }), { tone: 'warning' });
	return null;
}
