/**
 * Words and small decisions for the Channel settings dialog (design contract §7.13, §8.9, §9).
 * Kept out of the component so the copy and the save rules can be tested without a DOM.
 */
import { samePicked } from '$lib/announcementAis';
import { retentionLabel } from '$lib/privacy/privacyState';
import type { Translate } from '$lib/i18n/translate';
import type { SelectOption } from '$lib/components/ui/Select.svelte';
import type { Channel } from '$lib/socket-types';
import {
	LIVE_RETENTION,
	MESSAGE_RETENTION_PRESETS,
	type MessageRetentionDuration
} from '../../../../../shared/messageRetention.js';

export type ChannelSettingsTab = 'general' | 'permissions' | 'retention';

/** A retention choice as the server stores it: a preset, null (keep forever) or 'live'. */
export type RetentionChoice = MessageRetentionDuration | null | typeof LIVE_RETENTION;

/** The select's value for "keep forever" (null cannot be an option value). */
export const FOREVER_VALUE = 'forever';

/** Kinds that have a chat stream, and so a message lifetime, spoilers and history to clear. */
export function isChatLikeKind(kind: string | null | undefined): boolean {
	return !['wiki', 'forum', 'gallery', 'voice', 'category'].includes(kind || 'text');
}

/** Dialog title in sentence case, named by kind ("Channel settings", "Voice room settings"). */
export function channelSettingsTitle(kind: string | null | undefined, t: Translate): string {
	switch (kind) {
		case 'wiki':
			return t('chset_model.title_wiki');
		case 'forum':
			return t('chset_model.title_forum');
		case 'gallery':
			return t('chset_model.title_gallery');
		case 'voice':
			return t('chset_model.title_voice');
		case 'category':
			return t('chset_model.title_category');
		default:
			return t('chset_model.title_text');
	}
}

/** The scope note beside the title: the place itself, `#name` for chat rooms. */
export function channelSettingsNote(kind: string | null | undefined, name: string): string {
	return isChatLikeKind(kind) ? `#${name}` : name;
}

/** The sections this kind of channel has; Retention only where messages are kept. */
export function channelSettingsTabs(kind: string | null | undefined, t: Translate): { id: ChannelSettingsTab; label: string }[] {
	const tabs: { id: ChannelSettingsTab; label: string }[] = [
		{ id: 'general', label: t('chset_model.tab_general') },
		{ id: 'permissions', label: t('chset_model.tab_permissions') }
	];
	if (isChatLikeKind(kind)) tabs.push({ id: 'retention', label: t('chset_model.tab_retention') });
	return tabs;
}

const UNIT_MS: Record<string, number> = { s: 1000, sec: 1000, m: 60_000, min: 60_000, h: 3_600_000, d: 86_400_000 };

/** The two numbers of a live room as they were typed. Left empty, the room keeps the one it has; `unclear` cannot be read, so nothing may be saved with it. */
export function liveNumbers(time: string, count: string): { liveTtlMs?: number; liveCap?: number; unclear?: 'live_ttl' | 'live_cap' } {
	const [, amount, unit] = time.trim().toLowerCase().match(/^(\d+)\s*(s|sec|m|min|h|d)$/) ?? [];
	const liveTtlMs = Number(amount) * UNIT_MS[unit];
	if (time.trim() && !(liveTtlMs > 0 && Number.isSafeInteger(liveTtlMs))) return { unclear: 'live_ttl' };
	const liveCap = /^\d+$/.test(count.trim()) ? Number(count.trim()) : NaN;
	if (count.trim() && !(liveCap > 0 && Number.isSafeInteger(liveCap))) return { unclear: 'live_cap' };
	return { ...(time.trim() ? { liveTtlMs } : {}), ...(count.trim() ? { liveCap } : {}) };
}

/** Select value for a stored retention ('live' | preset | 'forever'). */
export function retentionValue(choice: RetentionChoice | undefined): string {
	if (choice === undefined) return '';
	return choice === null ? FOREVER_VALUE : choice;
}

/** Stored retention for a select value. */
export function retentionChoiceFor(value: string): RetentionChoice {
	return value === FOREVER_VALUE ? null : (value as RetentionChoice);
}

/** One option per lifetime, worded like the colophon's retention chip (§9.2). */
export function retentionOptions(t: Translate): SelectOption[] {
	return [
		{ value: LIVE_RETENTION, label: t('privacy.retention.live') },
		{ value: FOREVER_VALUE, label: t('privacy.retention.forever') },
		...MESSAGE_RETENTION_PRESETS.map((preset) => ({
			value: preset,
			label: retentionLabel(preset, t) ?? preset,
			group: t('chset_model.group_timed')
		}))
	];
}

/** Who manages a room, in the same words as the gate's top option and Admin › Channels. */

/** The hint a read-only row adds for members who cannot change it. */

/**
 * Who may open an ordinary room: nobody picked is everybody, otherwise one staff rank and up, or
 * the holders of any of the listed roles. The server keeps a rank and roles apart, and staff open
 * every room that asks for a role.
 */
export interface RoomAccess {
	/** '' | 'member' | 'moderator' | 'admin', and FOR_EVERYBODY for a new room in a folder */
	minRole: string;
	roleIds: string[];
}
export const OPEN_TO_ALL: RoomAccess = { minRole: '', roleIds: [] };
/** A new room in a folder is for the same people as the folder; this says everybody, on purpose. */
export const FOR_EVERYBODY = 'open';

export interface AccessChoice {
	id: string;
	label: string;
	/** Gets in as it is, so there is nothing to pick. */
	already?: boolean;
}

const RANKS: Record<string, string> = { member: 'chset_model.gate_member', moderator: 'chset_model.gate_moderator', admin: 'chset_model.managers_label' };
const isRank = (id: string) => Object.hasOwn(RANKS, id);

/** What is picked, as shown above the search. */
export function pickedAccess(access: RoomAccess, roles: { id: string; name: string }[], t: Translate): AccessChoice[] {
	if (access.roleIds.length) {
		return access.roleIds.map((id) => ({ id, label: roles.find((role) => role.id === id)?.name || t('role_pick.unknown') }));
	}
	if (access.minRole === FOR_EVERYBODY) return [{ id: FOR_EVERYBODY, label: t('chset_model.gate_all') }];
	return isRank(access.minRole) ? [{ id: access.minRole, label: t(RANKS[access.minRole]) }] : [];
}

/** What can still be picked and matches the typed words. The server's own roles come first. */
export function accessChoices(access: RoomAccess, roles: { id: string; name: string }[], query: string, t: Translate, inFolder = false): AccessChoice[] {
	const words = query.trim().toLocaleLowerCase();
	return [
		...(inFolder && access.minRole !== FOR_EVERYBODY ? [{ id: FOR_EVERYBODY, label: t('chset_model.gate_all') }] : []),
		...roles.filter((role) => role.name && !access.roleIds.includes(role.id)).map((role) => ({ id: role.id, label: role.name })),
		...Object.keys(RANKS)
			.filter((rank) => access.roleIds.length || rank !== access.minRole)
			.map((rank) => ({ id: rank, label: t(RANKS[rank]), ...(access.roleIds.length && rank !== 'member' ? { already: true } : {}) }))
	].filter((choice) => choice.label.toLocaleLowerCase().includes(words));
}

/** A role joins the picked roles; a rank stands alone, and so replaces them. */
export function pickAccess(access: RoomAccess, id: string): RoomAccess {
	if (isRank(id) || id === FOR_EVERYBODY) return { minRole: id, roleIds: [] };
	return { minRole: '', roleIds: access.roleIds.includes(id) ? access.roleIds : [...access.roleIds, id] };
}

export function dropAccess(access: RoomAccess, id: string): RoomAccess {
	return isRank(id) || id === FOR_EVERYBODY ? OPEN_TO_ALL : { minRole: '', roleIds: access.roleIds.filter((held) => held !== id) };
}

export function sameAccess(a: RoomAccess, b: RoomAccess): boolean {
	return a.minRole === b.minRole && a.roleIds.length === b.roleIds.length && a.roleIds.every((id) => b.roleIds.includes(id));
}

/** A room's entry in the answer of `/channel-gates`. Roles narrow a room more than "member" does. */
export function roomAccess(gates: { minRoles?: unknown; roleIds?: unknown }, room: string): RoomAccess {
	const rank = (gates.minRoles as Record<string, string> | undefined)?.[room] ?? '';
	const roles = (gates.roleIds as Record<string, string[]> | undefined)?.[room] ?? [];
	return roles.length ? { minRole: '', roleIds: roles } : { minRole: rank, roleIds: [] };
}

/** "Bakers, Painters", or the words for everybody. */
export function accessWords(access: RoomAccess, roles: { id: string; name: string }[], t: Translate): string {
	return pickedAccess(access, roles, t).map((choice) => choice.label).join(', ') || t('chset_model.gate_all');
}

/**
 * Where the "Offline copies and older history" switch lives for a kind, or null where it means
 * nothing. Chat streams keep it with the other retention rows; voice rooms, forums, wikis and
 * galleries have no Retention section, so it sits in General (their message lists still use it
 * for Load more and full-history search). Direct messages never had it, and a folder holds no
 * messages of its own.
 */
export function persistToggleTab(kind: string | null | undefined): ChannelSettingsTab | null {
	const k = kind || 'text';
	if (k === 'dm' || k === 'category') return null;
	return isChatLikeKind(k) ? 'retention' : 'general';
}

/** Rooms the gate applies to: not conversations, folders or the Welcome room. */
export function hasChannelGate(kind: string | null | undefined): boolean {
	return !['dm', 'group', 'category', 'reception'].includes(kind || 'text');
}

/** Only owners and admins may change a room's settings (the server checks the same). */
export function canManageChannel(role: string | null | undefined): boolean {
	return role === 'owner' || role === 'admin';
}

export type VoiceEntryMode = 'open' | 'muted' | 'listen_only';
export type ListenOnlySpeakers = 'owner' | 'admins' | 'moderators';
type StoredVoiceRules = { entryMode?: string | null; listenOnlySpeakers?: string | null } | null | undefined;

export function effectiveEntryMode(settings: StoredVoiceRules): VoiceEntryMode {
	const mode = settings?.entryMode;
	return mode === 'muted' || mode === 'listen_only' ? mode : 'open';
}

/**
 * Who speaks in a listen-only room, as the server reads it. A listen-only room with no saved
 * choice was made before the setting existed and stays strict.
 */
export function effectiveListenOnlySpeakers(settings: StoredVoiceRules): ListenOnlySpeakers {
	const chosen = settings?.listenOnlySpeakers;
	if (chosen === 'owner' || chosen === 'admins' || chosen === 'moderators') return chosen;
	return effectiveEntryMode(settings) === 'listen_only' ? 'owner' : 'admins';
}

/** "Only the owner" is the owner's to choose and to leave. */
export function listenOnlySpeakerChoices(t: Translate, isOwner: boolean, current: ListenOnlySpeakers): SelectOption[] {
	return (['owner', 'admins', 'moderators'] as const).map((value) => ({
		value,
		label: t(`chset_model.speakers_${value}`),
		disabled: !isOwner && (value === 'owner' || current === 'owner')
	}));
}

/** With "only the owner" saved, starting or ending listen-only is the owner's too. */
export function entryModeChoices(t: Translate, isOwner: boolean, stored: StoredVoiceRules): SelectOption[] {
	const held = !isOwner && effectiveListenOnlySpeakers(stored) === 'owner';
	const listening = effectiveEntryMode(stored) === 'listen_only';
	return (['open', 'muted', 'listen_only'] as const).map((value) => ({
		value,
		label: t(`chset_model.entry_${value}`),
		disabled: held && (listening || value === 'listen_only')
	}));
}

/** What a room says about itself, as the window's fields hold it. */
export interface RoomFields {
	name: string;
	description: string;
	forceSpoiler: boolean;
	watchQueueEnabled: boolean;
	persistMessages: boolean;
	voiceUserLimit: string;
	voiceForceSolo: boolean;
	voiceEntryMode: string;
	voiceListenOnlySpeakers: string;
}

export const roomFields = (room: Channel): RoomFields => ({
	name: room.name || '',
	description: room.description || '',
	forceSpoiler: room.forceSpoiler || false,
	watchQueueEnabled: room.watchQueueEnabled || false,
	persistMessages: room.persistMessages || false,
	voiceUserLimit: room.voiceSettings?.userLimit ? String(room.voiceSettings.userLimit) : '',
	voiceForceSolo: room.voiceSettings?.forceSolo === true,
	voiceEntryMode: effectiveEntryMode(room.voiceSettings),
	voiceListenOnlySpeakers: effectiveListenOnlySpeakers(room.voiceSettings)
});

/** A field nobody has touched goes on following the room. `before`: what the fields were filled in with. */
export function followRoom(mine: RoomFields, before: RoomFields, now: RoomFields): RoomFields {
	const next: Record<string, unknown> = { ...now };
	for (const field of Object.keys(now) as (keyof RoomFields)[]) if (mine[field] !== before[field]) next[field] = mine[field];
	return next as unknown as RoomFields;
}

export interface ChannelDraftBaseline extends RoomFields {
	renderWindow: number;
	gate: RoomAccess | null;
	/** Human space or AI space; null until the server has said what it is. */
	aiSpace: string | null;
	/** The AIs that may post in an announcement channel; null until known, and in other kinds. */
	announcementAis: number[] | null;
}

export type ChannelDraft = ChannelDraftBaseline & {
	/** Unsaved lifetime choice; undefined when unchanged. */
	retention: RetentionChoice | undefined;
	/** Any of the Live room fields typed in. */
	liveFields: string[];
};

/** True when Save would change something. Unloaded gates (null) never count as a change. */
export function channelDraftDirty(draft: ChannelDraft, base: ChannelDraftBaseline): boolean {
	if (draft.retention !== undefined) return true;
	if (draft.liveFields.some((value) => value.trim() !== '')) return true;
	if ((draft.name.trim() || base.name) !== base.name) return true;
	if (draft.gate !== null && base.gate !== null && !sameAccess(draft.gate, base.gate)) return true;
	if (draft.aiSpace !== null && base.aiSpace !== null && draft.aiSpace !== base.aiSpace) return true;
	if (draft.announcementAis && base.announcementAis && !samePicked(draft.announcementAis, base.announcementAis)) return true;
	return (
		draft.description !== base.description ||
		draft.forceSpoiler !== base.forceSpoiler ||
		draft.watchQueueEnabled !== base.watchQueueEnabled ||
		draft.persistMessages !== base.persistMessages ||
		draft.voiceUserLimit.trim() !== base.voiceUserLimit ||
		draft.voiceForceSolo !== base.voiceForceSolo ||
		draft.voiceEntryMode !== base.voiceEntryMode ||
		draft.voiceListenOnlySpeakers !== base.voiceListenOnlySpeakers ||
		draft.renderWindow !== base.renderWindow
	);
}

export interface ChangedSettings {
	name?: string;
	description?: string;
	forceSpoiler?: boolean;
	watchQueueEnabled?: boolean;
	persistMessages?: boolean;
	/** The server keeps what a save leaves out; `null` takes a limit away. */
	voiceSettings?: { userLimit?: number | null; forceSolo?: boolean; entryMode?: VoiceEntryMode; listenOnlySpeakers?: ListenOnlySpeakers };
}

/** How many people a voice room holds, as typed. Null for none. */
function userLimit(typed: string): number | null {
	const wanted = parseInt(typed.trim(), 10);
	return Number.isFinite(wanted) ? Math.min(99, Math.max(1, wanted)) : null;
}

/**
 * What this person changed, and nothing else: whatever somebody else changed meanwhile stays, and a line that breaks
 * has nothing to lose that was not touched.
 */
export function changedSettings(draft: ChannelDraft, base: ChannelDraftBaseline): ChangedSettings {
	const name = draft.name.trim();
	const voice = {
		...(draft.voiceUserLimit.trim() !== base.voiceUserLimit ? { userLimit: userLimit(draft.voiceUserLimit) } : {}),
		...(draft.voiceForceSolo !== base.voiceForceSolo ? { forceSolo: draft.voiceForceSolo } : {}),
		// An older listen-only room keeps its stricter rule until somebody really chooses another.
		...(draft.voiceEntryMode !== base.voiceEntryMode ? { entryMode: draft.voiceEntryMode as VoiceEntryMode } : {}),
		...(draft.voiceListenOnlySpeakers !== base.voiceListenOnlySpeakers ? { listenOnlySpeakers: draft.voiceListenOnlySpeakers as ListenOnlySpeakers } : {})
	};
	return {
		...(name && name !== base.name ? { name } : {}),
		...(draft.description !== base.description ? { description: draft.description } : {}),
		...(draft.forceSpoiler !== base.forceSpoiler ? { forceSpoiler: draft.forceSpoiler } : {}),
		...(draft.watchQueueEnabled !== base.watchQueueEnabled ? { watchQueueEnabled: draft.watchQueueEnabled } : {}),
		...(draft.persistMessages !== base.persistMessages ? { persistMessages: draft.persistMessages } : {}),
		...(Object.keys(voice).length ? { voiceSettings: voice } : {})
	};
}

/** Next tab for a key in a vertical tablist (↑/↓, Home/End); null when the key does nothing. */
export function nextTab<T>(tabs: T[], current: T, key: string): T | null {
	const index = tabs.indexOf(current);
	if (index < 0 || !tabs.length) return null;
	if (key === 'ArrowDown' || key === 'ArrowRight') return tabs[(index + 1) % tabs.length];
	if (key === 'ArrowUp' || key === 'ArrowLeft') return tabs[(index - 1 + tabs.length) % tabs.length];
	if (key === 'Home') return tabs[0];
	if (key === 'End') return tabs[tabs.length - 1];
	return null;
}

export type RetentionProblem = 'signin' | 'invalid' | 'unopened' | 'failed';

/**
 * Why the lifetime check did not answer. A person becomes a member of a community room by opening
 * it, and until then the server refuses with "Channel access denied". Other refusals (a ban, a
 * missing role) are not cured by opening the room, so they are not described that way.
 */
export function retentionProblem(status: number, serverError: unknown, isConversation: boolean): RetentionProblem {
	return status === 403 && serverError === 'Channel access denied' && !isConversation ? 'unopened' : 'failed';
}
