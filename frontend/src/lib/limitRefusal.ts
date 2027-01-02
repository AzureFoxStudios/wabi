import { get } from 'svelte/store';
import { locale } from 'svelte-i18n';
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

/** What nobody can do to a poll any more, from here (polls/block.ts) or from the server (socketio/poll_rules.rs). Each has its words under `delivery`. */
const POLLS = new Set(['poll_locked', 'poll_votes_there', 'poll_gone', 'poll_over']);

/** The key of the sentence for such a refusal. Null for any other. */
export function limitRefusalKey(answer: unknown): string | null {
	const code = (answer as { code?: unknown } | null)?.code;
	if (typeof code !== 'string') return null;
	return LIMITS.has(code) ? `limit_refusal.${code}` : POLLS.has(code) ? `delivery.${code}` : null;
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

/**
 * Why a message or an edit was not taken, by the server (socketio/messages.rs, group_members_messages.rs)
 * or already on this device (wabidb/drain.ts, messageStore.ts, messageEdits.ts). Each has its words under
 * `delivery.why_…`.
 */
const REASONS = new Set([
	'access_denied', 'authentication_required', 'timed_out', 'muted', 'rules_ack_required', 'announcement_staff_only',
	'e2ee_required', 'e2ee_attachment_invalid', 'rate_limited',
	'left_group', 'group_changed', 'signed_out', 'no_account', 'needs_account', 'not_kept', 'live_offline', 'live_no_files', 'later_off',
	'no_answer', 'edited_elsewhere', 'message_gone'
]);
/** Nothing was decided about the message: the server could not look it up. */
const COULD_NOT_CHECK = new Set(['authorization_unavailable', 'rules_unavailable', 'safety_unavailable']);
const CLOCK = { hour: 'numeric', minute: '2-digit' } as const;
/** Today only the time, otherwise the day too. */
function whenOver(end: number): string {
	const today = new Date(end).toDateString() === new Date().toDateString();
	return new Date(end).toLocaleString(get(locale) ?? undefined, today ? CLOCK : { month: 'short', day: 'numeric', ...CLOCK });
}

/** The reason alone, in the reader's language. Null where only the server's own sentence exists. */
export function refusalReason(answer: unknown): string | null {
	const { code, until } = (answer ?? {}) as { code?: unknown; until?: unknown };
	if (typeof code !== 'string') return null;
	if (!REASONS.has(code) && !COULD_NOT_CHECK.has(code)) return limitRefusalText(answer);
	const end = typeof until === 'string' ? Date.parse(until) : NaN;
	try {
		return code === 'timed_out' && Number.isFinite(end)
			? get(_)('delivery.why_timed_out_until', { values: { when: whenOver(end) } })
			: get(_)(`delivery.why_${COULD_NOT_CHECK.has(code) ? 'could_not_check' : code}`);
	} catch { return null; }
}

/** The same beside a message that was not sent. */
export function sendRefusalText(answer: unknown): string | null {
	const reason = refusalReason(answer);
	return reason && get(_)('delivery.not_sent', { values: { reason } });
}

/** The same for an edit: the message shows its old text again. */
export function editRefusalText(answer: unknown): string | null {
	const reason = refusalReason(answer);
	return reason && get(_)('delivery.edit_not_saved', { values: { reason } });
}

/** The same for a delete: the message stands there again. For most of it only the server's own sentence exists. */
export function deleteRefusalText(answer: unknown): string {
	const reason = refusalReason(answer) ?? (answer as { error?: string } | null)?.error ?? '';
	try { return get(_)('delivery.not_deleted', { values: { reason } }).trim(); }
	catch { return reason; }
}
