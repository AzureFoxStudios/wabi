/**
 * Words and states for a DM or group conversation's own chrome (design contract §7.16, §8.10,
 * §9.2): the composer-replacement row shown while sending is paused, plain-word errors for the
 * encryption actions, the message-lifetime choices, a call that did not start and the DMs hub
 * search.
 *
 * The privacy *state* is never worded here: the header chip and the colophon come from
 * privacyState.ts through PrivacyBadge, and the titles below reuse those exact words. This module
 * only says what the conversation is waiting for and what the member can do about it.
 *
 * Truth rules:
 * - The composer shows only when the room status is known and lets this member send; every other
 *   case (status not loaded yet, pending devices, someone else's server-readable choice, a key
 *   update, a page on plain http that has no key) is a paused row with its reason. Nothing here
 *   unpauses sending.
 * - A failed request never shows the raw Error.message (it is logged by the caller) and never
 *   says "E2EE": the member sees the cause in plain words and what stayed unchanged.
 */
import { get } from 'svelte/store';
import { addressIsToBlame, canKeepKeys } from '../canKeepKeys';
import type { E2eeRoomStatus } from '../e2ee';
import { MAX_DEVICES } from '../e2eeDevices';
import { E2eeUnansweredError } from '../e2eeSendFailure';
import { _ } from '../i18n';
import type { Translate } from '../i18n/translate';
import { privacyWords, retentionFact, retentionLabel } from '../privacy/privacyState';
import { callRefusedOnPhone } from '../refusedOnPhone';
import { roomRetention } from '../retentionDisplay';
import { activeServerUrl } from '../serverUrl';
import { MESSAGE_RETENTION_PRESETS } from '../../../../shared/messageRetention.js';

// ---------------------------------------------------------------------------- sending paused

export type DmSendGateKind = 'rekey' | 'pending' | 'without-ai' | 'no-encryption-here' | 'confirm-readable' | 'checking';
export type DmSendGateActionId = 'rekey' | 'check' | 'server-readable' | 'enable';

export interface DmSendGateAction {
	id: DmSendGateActionId;
	label: string;
	/** The verb in progress while the request runs ("Checking…"). */
	busyLabel: string;
}

/** What a person reads before they turn encryption on in a conversation with an AI account. */
export interface DmAiChoiceWords {
	before: string;
	choose: string;
	turnOn: string;
	turningOn: string;
}

export interface DmSendGate {
	kind: DmSendGateKind;
	/** Icon registry name, drawn in --w-seal: this row is about who can read the conversation. */
	glyph: 'lock' | 'lockOpen' | 'hourglass';
	/** The state in the words the header chip uses. */
	title: string;
	/** One plain sentence: why sending is paused and what changes it. */
	text: string;
	/** Who the room is waiting for, or '' when there is nothing to add. */
	detail: string;
	actions: DmSendGateAction[];
}

const say = (key: string, values?: Record<string, string>): string => get(_)(`dmconv.${key}`, { values });
const check = (): DmSendGateAction => ({ id: 'check', label: say('check_again'), busyLabel: say('checking_again') });
const sendReadable = (): DmSendGateAction => ({ id: 'server-readable', label: say('no_crypto_send'), busyLabel: say('no_crypto_sending') });
const rekey = (): DmSendGateAction => ({ id: 'rekey', label: say('rekey'), busyLabel: say('rekeying') });
/** Whose devices get no key yet. Over plain http some of them may never get one. */
const waitsFor = (names: string): string => [
	names ? say('waits_for', { names }) : say('waits_for_devices'),
	...(get(activeServerUrl).startsWith('http:') ? [say('waits_http')] : [])
].join(' ');

/**
 * The composer-replacement row for a conversation, or null when the composer may show.
 * `missing` names the participants whose devices are not ready yet ("Theo Park, 1 other").
 * The branch order is the send path's own: an encrypted room that needs new keys, then a new room
 * waiting for devices, then another member's server-readable choice this member has not
 * confirmed, then anything not yet known.
 *
 * `ai` is there when only AI accounts are without a device (`aiAccountsNotice`): then nothing
 * starts by itself, and the row says what encryption does to them before anybody presses it.
 * Without `encrypts` (a page on plain http) this device waits for nothing: an encrypted conversation
 * stays shut here, and a new one starts server-readable only when this member presses that.
 * Where this server is reached over plain http, the others may be on such a page too: then the row says
 * that waiting for their browser never ends.
 */
export function dmSendGate(status: E2eeRoomStatus | null | undefined, missing = '', ai: DmAiChoiceWords | null = null, encrypts = canKeepKeys()): DmSendGate | null {
	if (!encrypts && (status?.enabled || status?.pendingDefault)) {
		return {
			kind: 'no-encryption-here',
			glyph: 'lock',
			title: say(status.enabled ? 'no_crypto_locked_title' : 'no_crypto_title'),
			text: get(_)(!addressIsToBlame() ? 'messages.no_crypto_browser' : status.enabled ? 'messages.no_crypto_locked_text' : 'dmconv.no_crypto_text'),
			detail: status.enabled ? '' : say(addressIsToBlame() ? 'no_crypto_readable' : 'no_crypto_readable_https'),
			actions: status.enabled ? [] : [sendReadable()]
		};
	}
	if (status && !status.pendingDefault && !status.needsRekey && (!status.serverReadableSelected || status.serverReadableAllowedByMe)) {
		return null;
	}
	if (status?.enabled && status.needsRekey) {
		// The keys need every device, so until then a button for them would only fail.
		const waits = Boolean(status.missingUserIds?.length);
		return {
			kind: 'rekey',
			glyph: 'lock',
			title: say(status.startsAgain ? 'again_title' : 'rekey_title'),
			text: say(status.startsAgain === 'asked' ? 'again_asked' : status.startsAgain ? 'again_text' : 'rekey_text'),
			detail: waits ? waitsFor(missing.trim()) : say('rekey_detail'),
			actions: [waits ? check() : rekey()]
		};
	}
	if (status?.pendingDefault) {
		const words = privacyWords('encryption-pending', { conversation: true, t: get(_) });
		if (ai) {
			return {
				kind: 'without-ai',
				glyph: 'hourglass',
				title: words.word,
				text: ai.before,
				detail: ai.choose,
				actions: [{ id: 'enable', label: ai.turnOn, busyLabel: ai.turningOn }, sendReadable()]
			};
		}
		return {
			kind: 'pending',
			glyph: 'hourglass',
			title: words.word,
			text: words.sentence,
			detail: status.missingUserIds?.length ? waitsFor(missing.trim()) : say('devices_ready'),
			actions: [check(), sendReadable()]
		};
	}
	if (status?.serverReadableSelected && !status.serverReadableAllowedByMe) {
		return {
			kind: 'confirm-readable',
			glyph: 'lockOpen',
			title: privacyWords('server-readable', { conversation: true, t: get(_) }).word,
			text: say('other_chose_readable'),
			detail: say('encrypt_later'),
			actions: [sendReadable()]
		};
	}
	return {
		kind: 'checking',
		glyph: 'hourglass',
		title: privacyWords('checking', { t: get(_) }).word,
		text: say('paused_until_known'),
		detail: '',
		actions: [check()]
	};
}

export interface DmGateActionView {
	id: DmSendGateActionId;
	/** The verb in progress while its request runs, else the action's own label. */
	label: string;
	busy: boolean;
}

/**
 * One paused-row button as it should render now. "Check again" follows the status check; the
 * other actions follow the encryption request in flight. Components call this from a reactive
 * statement that names both flags, so a request that ends (or fails) re-enables the button.
 */
export function dmGateActionView(action: DmSendGateAction, state: { checking: boolean; busy: boolean }): DmGateActionView {
	const busy = action.id === 'check' ? state.checking : state.busy;
	return { id: action.id, label: busy ? action.busyLabel : action.label, busy };
}

// ---------------------------------------------------------------------------- action errors

export type DmEncryptionAction = 'check' | 'server-readable' | 'rekey' | 'enable';

export interface DmActionError {
	/** The request that failed; a failed check folds into the sending-paused row. */
	action: DmEncryptionAction;
	/** Bold one-line cause. */
	title: string;
	/** What stayed unchanged and what to do next. */
	text: string;
	/** All places for device keys are taken: a button leads to their list. */
	devicesFull?: boolean;
}

const UNCHANGED: Record<DmEncryptionAction, string> = {
	check: 'Sending stays paused until it can. Nothing was sent.',
	'server-readable': 'Nothing changed. Try again.',
	rekey: 'Nothing changed. Check participant devices and try again.',
	enable: 'Nothing changed. Try again.'
};

const FAILED: Record<DmEncryptionAction, string> = {
	check: "Couldn't check who can read this conversation",
	'server-readable': "Couldn't switch to server-readable",
	rekey: "Couldn't update the encryption keys",
	enable: "Couldn't turn on encryption"
};

function rawMessage(error: unknown): string {
	if (error instanceof Error) return error.message;
	return typeof error === 'string' ? error : '';
}

/**
 * Plain words for a failed encryption request. The cause is classified from the thrown message
 * but never repeats it: the member sees what happened and what is unchanged. `null` (the request
 * returned nothing) reads as the generic failure for the action.
 */
export function dmEncryptionError(action: DmEncryptionAction, error: unknown): DmActionError {
	const message = rawMessage(error).toLowerCase();
	const tail = UNCHANGED[action];
	if (message.includes('registered account') || message.includes('sign in with')) {
		return {
			action,
			title: 'This account can’t set up encryption',
			text: action === 'check'
				? 'Sign in with a registered account to send in this conversation. Nothing was sent.'
				: 'Sign in with a registered account, then try again. Nothing changed.'
		};
	}
	if (message.includes('active devices')) {
		return { action, title: get(_)('device_keys.full_title'), text: get(_)('device_keys.full_text', { values: { count: MAX_DEVICES } }), devicesFull: true };
	}
	if (message.includes('session expired') || message.includes('sign in again')) {
		return { action, title: 'Your session ended', text: `Sign in again, then try once more. ${action === 'check' ? 'Nothing was sent.' : 'Nothing changed.'}` };
	}
	if (message.includes('webcrypto')) {
		return { action, title: get(_)('dmconv.no_crypto_title'), text: `${get(_)(addressIsToBlame() ? 'dmconv.no_crypto_text' : 'messages.no_crypto_browser')} ${tail}` };
	}
	if (message.includes('persist') || message.includes('key material')) {
		return { action, title: 'This browser can’t keep encryption keys', text: `Try another browser, or leave private browsing. ${tail}` };
	}
	if (message.includes('missing') && message.includes('device')) {
		return { action, title: 'Some devices aren’t ready yet', text: `Everyone needs an updated Wabi on their device first. ${tail}` };
	}
	// The request may have gone through: nobody could say it afterwards.
	if (action === 'enable' && error instanceof E2eeUnansweredError) return { action, title: "Couldn't check whether encryption is on now", text: 'The server did not answer. Try again.' };
	return { action, title: FAILED[action], text: tail };
}

// ---------------------------------------------------------------------------- message lifetime

export interface DmRetentionOption {
	value: string;
	label: string;
}

/** '' is "until deleted" (the server's null); everything else is a preset such as '24h'. */
export const DM_RETENTION_FOREVER = '';

/**
 * The lifetime a conversation uses now: '' when kept until deleted, else its preset. Null when the
 * server has not said: mind that '' and null are both falsy and mean very different things.
 */
export function dmRetentionChoice(channel: { autoDeleteAfter?: unknown } | null | undefined): string | null {
	const kept = roomRetention(channel);
	return kept === 'forever' ? DM_RETENTION_FOREVER : kept;
}

/**
 * The "Keep new messages for" choices, as menu rows: "Until someone deletes them", "5 seconds" …
 * "90 days". The same rows serve the desktop menu and the phone sheet. All three helpers here use the
 * words of the retention chip (privacy/privacyState.ts); pass `$_` for the language on screen.
 */
export function dmRetentionOptions(t?: Translate): DmRetentionOption[] {
	return [DM_RETENTION_FOREVER, ...MESSAGE_RETENTION_PRESETS].map((value: string) => ({ value, label: retentionFact(value || 'forever', t) ?? value }));
}

/**
 * The lifetime said as the retention chip says it (§9.2): "Kept until someone deletes them",
 * "Kept 24 hours". Never a privacy claim. While it is not known, only what the control is for.
 */
export function dmRetentionPhrase(value: string | null, t?: Translate): string {
	if (value === null) return t ? t('chset.lifetime_label') : 'Message lifetime';
	return retentionLabel(value || 'forever', t) ?? value;
}

/** The control's accessible name. It starts with the visible words ("Kept 24 hours") so voice
 *  control can target what it sees (WCAG 2.5.3), then says what choosing does. */
export function dmRetentionControlLabel(value: string | null, t?: Translate): string {
	const kept = dmRetentionPhrase(value, t);
	return t ? t('dmconv.change_kept', { values: { kept } }) : `${kept}. Change how long new messages are kept`;
}

// ---------------------------------------------------------------------------- calls

/**
 * Plain words for a call that did not start, by cause: another call in progress, no connection,
 * a refused or missing microphone/camera, or anything else. The raw message is logged by the
 * caller and never shown.
 */
export function dmCallStartError(error: unknown, withVideo: boolean): string {
	const name = error && typeof error === 'object' && 'name' in error ? String((error as { name?: unknown }).name) : '';
	const message = rawMessage(error).toLowerCase();
	if (message.includes('already active') || message.includes('ringing')) {
		return 'You’re already in a call. Leave it, then start this one.';
	}
	if (
		message.includes('no connection') ||
		message.includes('offline') ||
		message.includes('not connected') ||
		message.includes('active server connection') ||
		message.includes('reconnect')
	) {
		return 'Not connected to the server. Calls start once you’re back online.';
	}
	const device = withVideo ? 'camera and microphone' : 'microphone';
	if (name === 'NotAllowedError' || name === 'SecurityError' || message.includes('permission') || message.includes('denied')) {
		return callRefusedOnPhone(error) ?? `Couldn’t use your ${device}. Allow access in your browser, then try again.`;
	}
	if (name === 'NotFoundError' || name === 'NotReadableError' || message.includes('device not found') || message.includes('could not start')) {
		return `No ${device} is available. Connect one, then try again.`;
	}
	return withVideo ? 'Couldn’t start the video call. Try again in a moment.' : 'Couldn’t start the call. Try again in a moment.';
}

// ---------------------------------------------------------------------------- hub search

/** True when any of the conversation's names contains the query (case and accents ignored). */
export function conversationMatches(query: string, names: ReadonlyArray<string | null | undefined>): boolean {
	const needle = fold(query);
	if (!needle) return true;
	return names.some((name) => typeof name === 'string' && fold(name).includes(needle));
}

function fold(value: string): string {
	return value.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
}
