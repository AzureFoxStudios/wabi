import { get } from 'svelte/store';
import { _ } from './i18n';

/**
 * What the server does not take because it is too long or too much, by the code in its answer
 * (message_content.rs, writing_limits.rs, whiteboard_policy.rs, conversation_notes.rs and upload_limits.rs). Each has its words under `limit_refusal`.
 */
const LIMITS = new Set([
	'message_too_long', 'encrypted_message_too_long', 'send_too_large',
	'title_too_long', 'too_many_tags', 'body_too_long', 'caption_too_long', 'link_too_long', 'settings_too_long', 'too_much_written', 'too_many_reviews', 'notes_full',
	'file_name_too_long', 'too_many_uploads', 'server_full',
	// Written in a room that kept nothing. By the time it got to the server the room keeps what is said (socketio/messages.rs).
	'room_keeps_now'
]);

/** The key of the sentence for such a refusal. Null for any other. */
export function limitRefusalKey(answer: unknown): string | null {
	const code = (answer as { code?: unknown } | null)?.code;
	return typeof code === 'string' && LIMITS.has(code) ? `limit_refusal.${code}` : null;
}

/** Such a refusal in the reader's language. Null for any other: the server's own words are shown. */
export function limitRefusalText(answer: unknown): string | null {
	const key = limitRefusalKey(answer);
	if (!key) return null;
	try {
		return get(_)(key);
	} catch {
		// The language is not set up yet: the server's English sentence says the same.
		return null;
	}
}

/** The same beside a message that was not sent. */
export function sendRefusalText(answer: unknown): string | null {
	const reason = limitRefusalText(answer);
	return reason && get(_)('delivery.not_sent', { values: { reason } });
}

/** The same for an edit: the message shows its old text again. */
export function editRefusalText(answer: unknown): string | null {
	const reason = limitRefusalText(answer);
	return reason && get(_)('delivery.edit_not_saved', { values: { reason } });
}
