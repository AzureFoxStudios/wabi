/**
 * Where decrypted content may go (docs/PRIVACY_STANCE.md, "Experimental encryption is not a
 * verified E2EE guarantee", point 6; AGENTS.md rule 13).
 *
 * A message from a room with experimental encryption is decrypted in this browser into an
 * ordinary `Message`. From then on, every renderer and menu action that sends message content
 * somewhere (a link preview on the server, media loaded from another host, a translation
 * service, a server-readable album index, Lore, a moderation report) has to ask first. This
 * module is that question, and the only place it is answered.
 *
 * Sources of truth, both existing:
 * - the message: `prepareIncomingE2eeMessage` (e2ee.ts) marks every decrypted or undecryptable
 *   envelope `e2ee: true, encrypted: true`; `messageStore` marks this device's own encrypted
 *   sends and edits the same way. A raw envelope prefix on the text counts too.
 * - the room: `privacyStateFor` (privacyState.ts) over the room's E2EE status
 *   (`dmE2eeState.cachedE2eeStatus`, seeded from this device's stored status). Encrypted and
 *   pending rooms keep content on the device, and so does a DM or group whose status is still
 *   being checked: fail closed until the server says.
 *
 * The answer carries its reason, so explanations say what is actually true: a room that is still
 * being checked is never told it is encrypted.
 *
 * Nothing here changes how messages are sent or encrypted.
 */
import type { Message } from '$lib/socket-types';
import { E2EE_MESSAGE_PREFIX, isE2eeObserved } from '$lib/e2eeEnvelope';
import { privacyStateFor, type PrivacyPolicy } from './privacyState';
import { proxiedTarget } from './remoteMedia';

type MessageFacts = Pick<Message, 'e2ee' | 'encrypted' | 'text' | 'attachmentEncryption' | 'files'>;

/** Why content stays on the device. */
export type KeepReason =
	/** The room has experimental encryption enabled. */
	| 'experimental-encryption'
	/** A new room waiting for participant devices (or an explicit server-readable choice). */
	| 'encryption-pending'
	/** A DM or group whose status this client does not know yet. */
	| 'checking'
	/** A DM or group whose status the server did not give after the retries (still kept). */
	| 'status-unavailable'
	/** The message itself arrived with experimental encryption. */
	| 'encrypted-message';

/**
 * True when THIS client saw this message under experimental encryption: it decrypted or failed
 * to decrypt an envelope, sent or edited one itself, or the text is still a raw envelope. Fields
 * from the wire (`encrypted`, `e2ee`, `attachmentEncryption`) are not trusted: the server echoes
 * a sender's `encrypted` field on plaintext sends.
 */
export function messageUnderExperimentalEncryption(message: Partial<MessageFacts> | null | undefined): boolean {
	if (!message) return false;
	if (isE2eeObserved(message)) return true;
	return typeof message.text === 'string' && message.text.startsWith(E2EE_MESSAGE_PREFIX);
}

export type RoomEgressInput = {
	/** Channel kind ('dm', 'group', 'text', …); null while unknown (fails closed). */
	channelType: string | null | undefined;
	/** The room's E2EE status, or null while it is unknown. */
	policy: PrivacyPolicy | null | undefined;
};

/** The room's reason to keep content on the device, or null for a server-readable room. */
export function roomKeepReason(input: RoomEgressInput): KeepReason | null {
	const state = privacyStateFor({ channelType: input.channelType ?? null, policy: input.policy ?? null });
	if (state === 'experimental-encryption' || state === 'encryption-pending' || state === 'checking') return state;
	return null;
}

export function roomKeepsContentOnDevice(input: RoomEgressInput): boolean {
	return roomKeepReason(input) !== null;
}

/** The one per-message answer: why this message's content stays on the device, or null. */
export function keepReasonFor(
	message: Partial<MessageFacts> | null | undefined,
	room: KeepReason | null | boolean
): KeepReason | null {
	const roomReason: KeepReason | null = room === true ? 'checking' : room === false ? null : room;
	if (roomReason === 'experimental-encryption') return roomReason;
	if (messageUnderExperimentalEncryption(message)) return 'encrypted-message';
	return roomReason;
}

export function contentStaysOnDevice(
	message: Partial<MessageFacts> | null | undefined,
	room: KeepReason | null | boolean
): boolean {
	return keepReasonFor(message, room) !== null;
}

// ---------------------------------------------------------------------------- words

/** The plain clause for a reason ("this conversation uses experimental encryption"). */
export function keepReasonClause(reason: KeepReason): string {
	switch (reason) {
		case 'experimental-encryption':
			return 'this conversation uses experimental encryption (not independently verified)';
		case 'encryption-pending':
			return 'this conversation is waiting for encryption to be set up';
		case 'checking':
			return 'Wabi is still checking this conversation’s encryption setting';
		case 'status-unavailable':
			return 'this server did not tell Wabi this conversation’s encryption setting';
		case 'encrypted-message':
			return 'Wabi sent or received this message with experimental encryption (not independently verified)';
	}
}

function sentence(clause: string): string {
	return clause.charAt(0).toUpperCase() + clause.slice(1);
}

function offBecause(reason: KeepReason): string {
	return `Off because ${keepReasonClause(reason)}.`;
}

/** Album actions (menu hint and toast). */
export function albumsHint(reason: KeepReason): string {
	if (albumsCanOpenByAgreement(reason)) {
		return `Albums are server-readable. ${offBecause(reason)} They open here once everyone in the conversation agrees: open Albums to agree.`;
	}
	return `Albums are server-readable. ${offBecause(reason)}`;
}
/**
 * The conversation's state is known, so its members can agree to server-readable albums
 * (dm/dmE2eeState.ts, roomAlbumsAgreed). While the state is unknown there is nothing to agree to.
 */
export function albumsCanOpenByAgreement(reason: KeepReason): boolean {
	return reason === 'experimental-encryption' || reason === 'encryption-pending' || reason === 'encrypted-message';
}
/** The name of the setting that allows "Add to gallery" from kept content (Settings, Privacy & security). */
export const PRIVATE_MEDIA_TO_GALLERY_SETTING = 'Add to gallery from private conversations';
export function galleryHint(reason: KeepReason): string {
	return `Galleries are server-readable. ${offBecause(reason)} To allow it anyway, turn on “${PRIVATE_MEDIA_TO_GALLERY_SETTING}” in Settings, Privacy & security.`;
}
export function forwardHint(reason: KeepReason): string {
	return `Forwarding sends the text as a new server-readable message. ${offBecause(reason)}`;
}
export function documentHint(reason: KeepReason): string {
	return `This document stays in the Reader on this device. A copy outside of it could be shared, and what is shared is server-readable. ${offBecause(reason)}`;
}
export function loreHint(reason: KeepReason): string {
	return `Lore is server-readable. ${offBecause(reason)}`;
}
export function blendImportHint(reason: KeepReason): string {
	return `Blender import runs on the server. ${offBecause(reason)}`;
}

/** The Albums surface for a DM or group whose content stays on the device. */
export function albumsUnavailable(reason: KeepReason): { title: string; text: string } {
	switch (reason) {
		case 'checking':
			return {
				title: 'Checking this conversation',
				text: 'Wabi is still checking this conversation’s encryption setting. Albums are stored server-readable, so they appear here once the conversation is known to be server-readable.'
			};
		case 'status-unavailable':
			return {
				title: 'Albums are off in this conversation',
				text: 'This server did not tell Wabi this conversation’s encryption setting, so Wabi treats it as possibly encrypted. Albums are stored server-readable, so they stay off. Reload or try again later.'
			};
		case 'encryption-pending':
			return {
				title: 'Albums are off in this conversation',
				text: 'This conversation is waiting for encryption to be set up. Albums are stored server-readable (the server operator could see file names and album contents), so they stay off. Share files in the conversation instead.'
			};
		case 'encrypted-message':
			return {
				title: 'Albums are off for these messages',
				text: 'Wabi sent or received these messages with experimental encryption (not independently verified). Albums are stored server-readable (the server operator could see file names and album contents), so they are off. Share files in the conversation instead.'
			};
		case 'experimental-encryption':
			return {
				title: 'Albums are off in this conversation',
				text: 'This conversation uses experimental encryption (not independently verified). Albums are stored server-readable (the server operator could see file names and album contents), so they are off. Share files in the conversation instead.'
			};
	}
}

/** Shown once per kept message with links. */
export const LINK_PREVIEW_OFF_HINT = 'No link previews here. Images and players from other sites load only if you choose; audio and video links are not played here.';

/**
 * The click-to-load control for media hosted elsewhere. Every host the click would contact is
 * named; a URL on a server proxy endpoint (`/api/…?url=…`) is named by the outside host it
 * fetches, with "via this Wabi server".
 */
export function remoteLoadLabel(urls: string | string[]): string {
	return `Load from ${remoteHosts(urls).join(', ')}`;
}
export function remoteLoadHint(urls: string | string[]): string {
	const hosts = remoteHosts(urls);
	const who = hosts.length === 1 ? hosts[0] : `${hosts.slice(0, -1).join(', ')} and ${hosts[hosts.length - 1]}`;
	return `Loading contacts ${who}, which ${hosts.length === 1 ? 'learns' : 'learn'} that this was opened.`;
}

function remoteHosts(urls: string | string[]): string[] {
	const list = Array.isArray(urls) ? urls : [urls];
	return [...new Set(list.map(describeRemote))];
}

function describeRemote(url: string): string {
	const target = proxiedTarget(url);
	return target ? `${hostOf(target)} (via this Wabi server)` : hostOf(url);
}

export function hostOf(url: string): string {
	try {
		return new URL(url, typeof location !== 'undefined' ? location.href : 'https://wabi.invalid/').host || 'another site';
	} catch {
		return 'another site';
	}
}

// ---------------------------------------------------------------------------- translation consent

/**
 * Manual translation of kept content sends its text to the translation service the member
 * configured. Ask once per room per session. Consent lives in memory only (a reload clears it)
 * and is keyed by the caller's `roomKey`, which names the server, the account and the room, so a
 * server or account switch never inherits it.
 */
const translationConsent = new Set<string>();

export type TranslationConsentRequest = {
	title: string;
	body: string;
	confirm: string;
};

export function translationConsentRequest(providerUrl: string, reason: KeepReason): TranslationConsentRequest {
	return {
		title: 'Send this message to your translation service?',
		body: `${sentence(keepReasonClause(reason))}. Translating sends this message’s text to ${hostOf(providerUrl)}, the translation service set in Add-ons. You will not be asked again in this conversation until you reload.`,
		confirm: 'Send to translate'
	};
}

/**
 * Resolve whether a manual translation may go out. `ask` shows the confirm dialog; it is only
 * called for kept content and only once per `roomKey`.
 */
export async function mayTranslate(options: {
	roomKey: string;
	reason: KeepReason | null;
	providerUrl: string;
	ask: (request: TranslationConsentRequest) => Promise<boolean>;
}): Promise<boolean> {
	if (!options.reason) return true;
	if (translationConsent.has(options.roomKey)) return true;
	const allowed = await options.ask(translationConsentRequest(options.providerUrl, options.reason));
	if (allowed) translationConsent.add(options.roomKey);
	return allowed;
}

/** Tests only: forget every consent. */
export function clearTranslationConsent(): void {
	translationConsent.clear();
}
