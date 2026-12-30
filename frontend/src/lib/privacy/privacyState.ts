/**
 * The one privacy state source (design contract §7.20, §9.2, §9.5).
 *
 * Every privacy label in the app (composer colophon, DM header seal chip, thread-list chips,
 * palette results, the privacy popover) is derived here and worded here, so two surfaces can
 * never describe the same room differently. Components render the result through
 * `PrivacyBadge.svelte` / `PrivacyPopover.svelte`; they do not write their own privacy copy.
 *
 * Truth rules this module enforces:
 * - It returns only states the branch can actually derive. Known shared channel types (anything
 *   but `dm` / `group`) are always Server-readable. DMs and groups are labelled from the room's
 *   authenticated E2EE status (`/api/e2ee/rooms/:id`): pending, server-readable by choice,
 *   experimental encryption, or (older rooms without a new-room policy) server-readable. Until
 *   that status is known the state is Checking: a missing or failed policy request never becomes
 *   an encryption claim.
 * - "Server-readable by choice" comes only from this member's own server-readable choice. The
 *   §7.20 row "the sender turned encryption off in a room whose policy is encrypted" cannot
 *   happen on this branch: an encrypted room always encrypts (`encryptMessageForChannel`) and the
 *   server refuses to downgrade it, so a stale `encryptSend: false` never outranks the room.
 * - Retention is never evidence of confidentiality. "Live only" rooms are still server-readable;
 *   retention gets its own words (`retentionLabel`) and is never part of the privacy word.
 * - A device-local DM mode preference (`dmPrivacyMode.ts`) is not room policy and never changes
 *   the derived state.
 * - Words follow the vocabulary in §9.2 exactly: "Server-readable", "Server-readable by
 *   choice", "Encryption pending", "Experimental encryption" (always with "Not independently
 *   verified"). Never "Secure", "End-to-end encrypted", "E2EE", "verified" on its own,
 *   "encrypted" without "experimental", or "private" for retention.
 */
import type { Translate } from '$lib/i18n/translate';
import type { DMPrivacyMode } from '../dmPrivacyMode';
import { shouldAttemptE2eeForChannelType } from '../e2eeChannelPolicy';
import { currentRetentionFromPrivacy } from '../retentionDisplay';

export type PrivacyState =
	| 'server-readable'
	| 'server-readable-by-choice'
	| 'encryption-pending'
	| 'experimental-encryption'
	| 'checking';

export const PRIVACY_STATES: readonly PrivacyState[] = Object.freeze([
	'server-readable',
	'server-readable-by-choice',
	'encryption-pending',
	'experimental-encryption',
	'checking'
]);

export function isPrivacyState(value: unknown): value is PrivacyState {
	return typeof value === 'string' && (PRIVACY_STATES as readonly string[]).includes(value);
}

/**
 * What the server has told this client about a room. Structural on purpose: it accepts the
 * E2EE room status (`E2eeRoomStatus` from `/api/e2ee/rooms/:id`), the member privacy summary
 * (`/api/privacy/channels/:id`), or both merged. Only the fields below are read.
 */
export type PrivacyPolicy = {
	// E2EE room status (DMs and groups). The server sets at most one of these three.
	/** The room has an active experimental encryption key. */
	enabled?: boolean | null;
	/** New private room waiting for participant devices (or an explicit server-readable choice). */
	pendingDefault?: boolean | null;
	/** Someone chose the server-readable fallback for this room. */
	serverReadableSelected?: boolean | null;
	/** This member consented to the server-readable fallback on their own account. */
	serverReadableAllowedByMe?: boolean | null;
	// Member privacy summary.
	/** Server's confidentiality class for the room ('server_readable' | 'experimental_e2ee'). */
	confidentiality?: string | null;
	e2ee?: boolean | null;
	/** True for DMs and groups, false for shared channels. */
	privateConversation?: boolean | null;
	/** Retention label: 'live', 'forever' or a duration such as '24h' / '7d'. Never evidence. */
	retention?: string | null;
};

export type PrivacyInput = {
	/** Channel kind ('text', 'voice', 'forum', 'dm', 'group', …). Unknown is not assumed shared. */
	channelType?: string | null;
	/** The channel itself, when that is what the caller holds; `channelType` wins. */
	channel?: { type?: string | null } | null;
	/** The composer will wrap the next send in an encrypted envelope. */
	encryptSend?: boolean | null;
	/** Device-local DM mode preference. Accepted for callers' convenience; never evidence. */
	dmMode?: DMPrivacyMode | null;
	/** The room policy, or null/undefined while it is loading (or could not be loaded). */
	policy?: PrivacyPolicy | null;
};

/** DMs and groups are the only rooms that can carry experimental encryption. */
export function isPrivateConversationType(channelType: string | null | undefined): boolean {
	return channelType === 'dm' || channelType === 'group';
}

function hasRoomStatus(policy: PrivacyPolicy): boolean {
	return (
		typeof policy.enabled === 'boolean' ||
		typeof policy.pendingDefault === 'boolean' ||
		typeof policy.serverReadableSelected === 'boolean'
	);
}

function policySaysEncrypted(policy: PrivacyPolicy): boolean {
	return policy.enabled === true || policy.e2ee === true || policy.confidentiality === 'experimental_e2ee';
}

/** Derive the one privacy state for a room. Pure; see the module comment for the rules. */
export function privacyStateFor(input: PrivacyInput = {}): PrivacyState {
	const { encryptSend, policy } = input;
	const channelType = input.channelType ?? input.channel?.type ?? null;

	// Known shared channel kinds never carry encryption: always Server-readable, whatever a
	// stale flag or summary says. Unknown kinds stay fail-closed (see e2eeChannelPolicy.ts).
	if (!shouldAttemptE2eeForChannelType(channelType)) return 'server-readable';
	if (policy?.privateConversation === false) return 'server-readable';

	if (!policy) {
		// The composer is only told to encrypt once the room status said so.
		return encryptSend === true ? 'experimental-encryption' : 'checking';
	}

	if (policy.pendingDefault === true) return 'encryption-pending';
	if (policy.serverReadableSelected === true) {
		// The fallback needs each sender's own choice. Until this member makes it their messages
		// are held, and what the room holds is plainly server-readable.
		return policy.serverReadableAllowedByMe === true ? 'server-readable-by-choice' : 'server-readable';
	}
	// The room policy wins over the composer flag: an encrypted room cannot send plaintext (the
	// send path always encrypts and the server refuses a downgrade), so `encryptSend: false` here
	// is only a stale or default flag, never this member's choice.
	if (policySaysEncrypted(policy)) return 'experimental-encryption';
	// The room status says it is not encrypted, pending or by choice: an older room.
	if (hasRoomStatus(policy)) return 'server-readable';
	// A summary alone cannot tell an older plaintext room from a pending or by-choice one.
	return 'checking';
}

// ---------------------------------------------------------------------------- subject

/**
 * Raw facts a badge derives from. The channel kind must be stated (null while it is unknown), so
 * a caller cannot forget it and leave a community channel on "Checking privacy…" for good.
 */
export type PrivacySubjectInput = PrivacyInput &
	({ channelType: string | null | undefined } | { channel: { type?: string | null } | null | undefined });

/**
 * What a badge or popover needs to word a room: its state, and whether it is a DM or group
 * ("this conversation"). Pass the raw `input` and both are derived from it, or pass a ready
 * `state` together with `conversation`. A state alone is not enough: an older DM and a community
 * channel are both Server-readable, and only `conversation` tells "this channel" from "this
 * conversation".
 */
export type PrivacySubject =
	| { input: PrivacySubjectInput; state?: PrivacyState | null; conversation?: boolean }
	| { state: PrivacyState | null; conversation: boolean; input?: null };

export type ResolvedPrivacySubject = { state: PrivacyState; conversation: boolean };

/**
 * The state and conversation flag a badge words. A given `state` wins over `input` (a value
 * that is not one of the five reads as Checking); an explicit `conversation` wins over the
 * input's channel kind. Untyped callers that give neither still get a truthful answer: only DMs
 * and groups can be pending, encrypted or server-readable by choice.
 */
export function resolvePrivacySubject(
	subject: { state?: PrivacyState | null; input?: PrivacyInput | null; conversation?: boolean | null } = {}
): ResolvedPrivacySubject {
	const { state: given, input, conversation } = subject;
	const state: PrivacyState =
		given == null ? privacyStateFor(input ?? {}) : isPrivacyState(given) ? given : 'checking';
	if (typeof conversation === 'boolean') return { state, conversation };
	const channelType = input?.channelType ?? input?.channel?.type ?? null;
	if (channelType) return { state, conversation: isPrivateConversationType(channelType) };
	// The channel kind is still loading. The policy can still tell: the summary says whether the
	// room is private, and only DMs and groups have an E2EE room status at all.
	const policy = input?.policy;
	if (typeof policy?.privateConversation === 'boolean') return { state, conversation: policy.privateConversation };
	if (policy && hasRoomStatus(policy)) return { state, conversation: true };
	return {
		state,
		conversation:
			state === 'encryption-pending' || state === 'experimental-encryption' || state === 'server-readable-by-choice'
	};
}

// ---------------------------------------------------------------------------- words

/**
 * The words below are the contract's own, in English. A screen passes `$_` and gets them from the
 * catalog in the person's language; privacyState.test.ts keeps the English catalog equal to them.
 */
const say = (t: Translate | undefined, key: string, english: string, values?: Record<string, unknown>): string =>
	t ? t(`privacy.${key}`, { values }) : english;
const slug = (state: PrivacyState): string => state.replaceAll('-', '_');
/** Only "this channel" / "this conversation" sentences exist twice in the catalog. */
const inPlace = (state: PrivacyState, conversation: boolean): string =>
	slug(state) + (conversation && state === 'server-readable' ? '_conversation' : '');

export type PrivacySurface = 'desktop' | 'phone';
export type PrivacyGlyph = 'lockOpen' | 'hourglass' | 'lock';

export type PrivacyWordsOptions = {
	/** 'phone' uses the short sentences (§7.20; phones and the phone shell up to 768px). */
	surface?: PrivacySurface;
	/** DMs and groups: "this channel" becomes "this conversation" (not on the phone, where it is just "it all"). */
	conversation?: boolean;
	/** The screen's `$_`: the words in the person's language. */
	t?: Translate;
};

export type PrivacyWords = {
	state: PrivacyState;
	/** Icon registry name: open lock, hourglass or closed lock. */
	glyph: PrivacyGlyph;
	/** The state word ("Server-readable"). Never omitted, including on phones. */
	word: string;
	/** The plain sentence after the word ("" when the state has none). */
	sentence: string;
	/** Full word and desktop sentence in one line, for `title` and accessible descriptions. */
	title: string;
};

type WordRow = { glyph: PrivacyGlyph; word: string; desktop: string; phone: string; phoneWord?: string };

/** The §7.20 table, verbatim. Sentences are written for a channel; see `inConversation`. */
const WORDS: Record<PrivacyState, WordRow> = {
	'server-readable': {
		glyph: 'lockOpen',
		word: 'Server-readable',
		desktop: 'Whoever runs this server can read the messages in this channel.',
		phone: 'Whoever runs this server can read it all.'
	},
	'server-readable-by-choice': {
		glyph: 'lockOpen',
		word: 'Server-readable by choice',
		desktop: 'You chose to send without encryption in this conversation.',
		phone: 'You chose server-readable.'
	},
	'encryption-pending': {
		glyph: 'hourglass',
		word: 'Encryption pending',
		desktop: "Messages wait for everyone's devices. You can choose to send server-readable instead.",
		phone: 'Waiting for devices.'
	},
	'experimental-encryption': {
		glyph: 'lock',
		word: 'Experimental encryption',
		desktop: 'Not independently verified.',
		phone: 'Not independently verified.'
	},
	checking: {
		glyph: 'hourglass',
		word: 'Checking privacy…',
		desktop: '',
		// The phone column gives the short form of the whole label.
		phone: '',
		phoneWord: 'Checking…'
	}
};

function inConversation(text: string, conversation: boolean): string {
	return conversation ? text.replace(/\bthis channel\b/g, 'this conversation') : text;
}

function rowFor(state: PrivacyState): { state: PrivacyState; row: WordRow } {
	return isPrivacyState(state) ? { state, row: WORDS[state] } : { state: 'checking', row: WORDS.checking };
}

/** The exact words for a state on a surface. An unknown state reads as Checking. */
export function privacyWords(state: PrivacyState, options: PrivacyWordsOptions = {}): PrivacyWords {
	const surface = options.surface ?? 'desktop';
	const conversation = options.conversation ?? false;
	const { state: known, row } = rowFor(state);
	const { t } = options;
	const long = say(t, `state.${slug(known)}`, row.word);
	const word = surface === 'phone' && row.phoneWord ? say(t, `state.${slug(known)}_short`, row.phoneWord) : long;
	// The title always carries the full desktop sentence, so a short phone label loses nothing.
	const full = row.desktop && say(t, `sentence.${inPlace(known, conversation)}`, inConversation(row.desktop, conversation));
	const sentence = surface === 'phone' ? row.phone && say(t, `phone.${inPlace(known, conversation)}`, inConversation(row.phone, conversation)) : full;
	return {
		state: known,
		glyph: row.glyph,
		word,
		sentence,
		title: full ? `${long} · ${full}` : long
	};
}

// ---------------------------------------------------------------------------- retention

const UNIT_WORDS: Record<string, [string, string]> = {
	s: ['second', 'seconds'],
	m: ['minute', 'minutes'],
	h: ['hour', 'hours'],
	d: ['day', 'days']
};

/** Accepts a policy object or its retention label; returns the validated label or null. */
function normalizedRetention(policy: PrivacyPolicy | string | null | undefined): string | null {
	const raw = typeof policy === 'string' ? policy : policy?.retention;
	if (typeof raw !== 'string') return null;
	// Reuse the room-policy reader so aliases ('1d' → '24h') and bounds match the rest of the app.
	return currentRetentionFromPrivacy({ channelId: 'room', retention: raw }, 'room');
}

function durationWords(label: string, t?: Translate): string | null {
	const match = /^(\d+)([smhd])$/.exec(label);
	if (!match) return null;
	const count = Number(match[1]);
	const [one, many] = UNIT_WORDS[match[2]];
	return say(t, `duration.${one}_${count === 1 ? 'one' : 'many'}`, `${count} ${count === 1 ? one : many}`, { count });
}

/**
 * The retention chip: "Kept until someone deletes them", "Kept 24 hours", "Live only · not
 * saved". Null when the policy does not say (never a guessed default). Retention is a separate
 * fact, never a privacy claim.
 */
export function retentionLabel(policy: PrivacyPolicy | string | null | undefined, t?: Translate): string | null {
	const label = normalizedRetention(policy);
	if (!label) return null;
	if (label === 'forever') return say(t, 'retention.forever', 'Kept until someone deletes them');
	if (label === 'live') return say(t, 'retention.live', 'Live only · not saved');
	const duration = durationWords(label, t);
	return duration ? say(t, 'retention.kept_for', `Kept ${duration}`, { duration }) : null;
}

/**
 * The retention chip's tooltip. It says what the lifetime applies to and, for Live, that not
 * saving messages is not the same as hiding them.
 */
export function retentionTitle(policy: PrivacyPolicy | string | null | undefined, t?: Translate): string | null {
	const label = normalizedRetention(policy);
	if (!label) return null;
	if (label === 'live') {
		return say(t, 'retention.title_live', 'New messages are shown live and not saved. Not saving them does not hide them from the server operator.');
	}
	if (label === 'forever') return say(t, 'retention.title_forever', 'New messages are kept until someone deletes them.');
	const duration = durationWords(label, t);
	return duration
		? say(t, 'retention.title_duration', `New messages are hidden after ${duration}. They are not erased: the stored record stays on the server. Earlier messages keep the lifetime they were sent with.`, { duration })
		: null;
}

/** The popover's "Kept" fact: "Until someone deletes them", "24 hours", "Live only · not saved". */
export function retentionFact(policy: PrivacyPolicy | string | null | undefined, t?: Translate): string | null {
	const label = normalizedRetention(policy);
	if (!label) return null;
	if (label === 'forever') return say(t, 'retention.fact_forever', 'Until someone deletes them');
	if (label === 'live') return say(t, 'retention.fact_live', 'Live only · not saved');
	return durationWords(label, t);
}

/** The colophon shows the retention chip only when messages are not kept until deleted. */
export function retentionChipVisible(policy: PrivacyPolicy | string | null | undefined): boolean {
	const label = normalizedRetention(policy);
	return label !== null && label !== 'forever' && retentionLabel(label) !== null;
}

// ---------------------------------------------------------------------------- popover

/** §9.2 privacy explanation (popover, Privacy & security, /privacy, PrivacyCenter). */
export const PRIVACY_EXPLANATION =
	"New DMs and groups start encryption-pending and use experimental encryption once everyone's devices are ready. Sending server-readable instead needs each sender's choice. The encryption has not been independently verified, and it does not hide everything from the server operator.";

export const PRIVACY_LINK_LABEL = 'How privacy works in Wabi';
export const PRIVACY_LINK_HREF = '/privacy';

/** What the server operator can read, per state. Written for a channel; see `inConversation`. */
const BODY: Record<PrivacyState, string> = {
	'server-readable': 'Whoever runs this server can read the messages in this channel.',
	'server-readable-by-choice':
		'You chose to send without encryption in this conversation. The server operator can read messages sent this way.',
	'encryption-pending': "Messages wait for everyone's devices. You can choose to send server-readable instead.",
	'experimental-encryption':
		"New messages get experimental encryption on the sender's device before they reach the server. The server operator can still see who is in this conversation and when messages are sent. Most photos get a small preview with the same encryption. From it, the operator can tell which files are photos and how large each preview is. Earlier messages keep the protection they were sent with.",
	// Neutral on purpose: while checking, the caller may not know yet whether this is a DM.
	checking: 'Asking the server who can read messages here.'
};

/** The popover body: what the server operator can read in this state. */
export function privacyPopoverBody(state: PrivacyState, options: { conversation?: boolean; t?: Translate } = {}): string {
	const { state: known } = rowFor(state);
	const conversation = options.conversation ?? false;
	return say(options.t, `popover.${inPlace(known, conversation)}`, inConversation(BODY[known], conversation));
}

export type PrivacyFact = { term: string; value: string };

export type PrivacyFactsOptions = {
	conversation?: boolean;
	/** "#general · Common Ground" or "Theo Park". Omitted when not given. */
	room?: string | null;
	/** Policy or retention label for the "Kept" fact. Omitted when the policy does not say. */
	retention?: PrivacyPolicy | string | null;
	/** The screen's `$_`: the words in the person's language. */
	t?: Translate;
};

function encryptionFact(state: PrivacyState, conversation: boolean, t?: Translate): string {
	switch (state) {
		case 'experimental-encryption':
			return say(t, 'facts.encryption_experimental', 'Experimental · not independently verified');
		case 'encryption-pending':
			return say(t, 'facts.encryption_pending', 'Pending · waiting for devices');
		case 'server-readable-by-choice':
			return say(t, 'facts.encryption_off_by_choice', 'Off · you chose server-readable');
		case 'server-readable':
			return conversation ? say(t, 'facts.encryption_off_conversation', 'Off in this conversation') : say(t, 'facts.encryption_channels', 'Only for DMs and groups');
		default:
			return say(t, 'facts.encryption_checking', 'Checking…');
	}
}

/** The popover's facts list, in order: Room, Kept, Encryption. */
export function privacyFacts(state: PrivacyState, options: PrivacyFactsOptions = {}): PrivacyFact[] {
	const facts: PrivacyFact[] = [];
	const { t } = options;
	const room = options.room?.trim();
	if (room) facts.push({ term: say(t, 'facts.room', 'Room'), value: room });
	const kept = retentionFact(options.retention, t);
	if (kept) facts.push({ term: say(t, 'facts.kept', 'Kept'), value: kept });
	facts.push({ term: say(t, 'facts.encryption', 'Encryption'), value: encryptionFact(rowFor(state).state, options.conversation ?? false, t) });
	return facts;
}
