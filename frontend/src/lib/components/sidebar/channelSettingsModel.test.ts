import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
	FOREVER_VALUE,
	accessChoices,
	accessWords,
	dropAccess,
	OPEN_TO_ALL,
	pickAccess,
	pickedAccess,
	roomAccess,
	sameAccess,
	canManageChannel,
	channelDraftDirty,
	channelSettingsNote,
	channelSettingsTabs,
	channelSettingsTitle,
	effectiveEntryMode,
	effectiveListenOnlySpeakers,
	entryModeChoices,
	hasChannelGate,
	isChatLikeKind,
	listenOnlySpeakerChoices,
	nextTab,
	persistToggleTab,
	retentionChoiceFor,
	retentionOptions,
	retentionProblem,
	retentionValue,
	type ChannelDraft,
	type ChannelDraftBaseline
} from './channelSettingsModel';
import en from '../../i18n/locales/en.json';
import type { Translate } from '../../i18n/translate';
const tr: Translate = (id, options) => String(id.split('.').reduce<unknown>((o, k) => (o as Record<string, unknown> | undefined)?.[k], en) ?? id)
	.replace(/\{(\w+)\}/g, (_, name) => String(options?.values?.[name]));

const here = dirname(fileURLToPath(import.meta.url));
const modalSource = readFileSync(join(here, 'ChannelSettingsModal.svelte'), 'utf8');

const base: ChannelDraftBaseline = {
	name: 'introductions',
	description: 'Say hello',
	forceSpoiler: false,
	watchQueueEnabled: false,
	persistMessages: false,
	voiceUserLimit: '',
	voiceForceSolo: false,
	voiceEntryMode: 'open',
	voiceListenOnlySpeakers: 'admins',
	renderWindow: 250,
	gate: OPEN_TO_ALL,
	aiSpace: '',
	announcementAis: [],
	afkAnnounce: true
};
const draft = (patch: Partial<ChannelDraft> = {}): ChannelDraft => ({ ...base, retention: undefined, liveFields: [], ...patch });

describe('channel settings words', () => {
	test('titles are sentence case and named by kind', () => {
		expect(channelSettingsTitle('text', tr)).toBe('Channel settings');
		expect(channelSettingsTitle(undefined, tr)).toBe('Channel settings');
		expect(channelSettingsTitle('wiki', tr)).toBe('Wiki settings');
		expect(channelSettingsTitle('voice', tr)).toBe('Voice room settings');
		expect(channelSettingsTitle('category', tr)).toBe('Folder settings');
	});

	test('the scope note names the place without a text glyph', () => {
		expect(channelSettingsNote('text', 'general')).toBe('#general');
		expect(channelSettingsNote('wiki', 'community-guide')).toBe('community-guide');
	});

	test('Retention is a section only where a chat stream keeps messages', () => {
		expect(channelSettingsTabs('text', tr).map((tab) => tab.id)).toEqual(['general', 'permissions', 'retention']);
		expect(channelSettingsTabs('forum', tr).map((tab) => tab.id)).toEqual(['general', 'permissions']);
		expect(channelSettingsTabs('voice', tr).map((tab) => tab.id)).toEqual(['general', 'permissions']);
		expect(isChatLikeKind('gallery')).toBe(false);
		expect(isChatLikeKind('lore')).toBe(true);
	});

	test('lifetimes read like the colophon chip and never say private', () => {
		const options = retentionOptions(tr);
		expect(options[0]).toEqual({ value: 'live', label: 'Live only · not saved' });
		expect(options[1]).toEqual({ value: FOREVER_VALUE, label: 'Kept until someone deletes them' });
		expect(options.find((option) => option.value === '24h')?.label).toBe('Kept 24 hours');
		expect(options.every((option) => !/private/i.test(option.label))).toBe(true);
		expect(options.filter((option) => option.group === 'Timed').length).toBe(14);
	});

	test('select values round-trip the stored lifetime', () => {
		expect(retentionValue(null)).toBe(FOREVER_VALUE);
		expect(retentionValue(undefined)).toBe('');
		expect(retentionValue('live')).toBe('live');
		expect(retentionChoiceFor(FOREVER_VALUE)).toBeNull();
		expect(retentionChoiceFor('7d')).toBe('7d');
	});

	test('the gate matches the server roles and skips conversations and folders', () => {
		expect(accessChoices(OPEN_TO_ALL, [], '', tr).map((choice) => choice.id)).toEqual(['member', 'moderator', 'admin']);
		expect(hasChannelGate('text')).toBe(true);
		expect(hasChannelGate('voice')).toBe(true);
		for (const kind of ['dm', 'group', 'category', 'reception']) expect(hasChannelGate(kind)).toBe(false);
	});

	test('the offline-copies switch stays reachable for every kind that has messages', () => {
		expect(persistToggleTab('text')).toBe('retention');
		expect(persistToggleTab(undefined)).toBe('retention');
		expect(persistToggleTab('group')).toBe('retention');
		for (const kind of ['voice', 'forum', 'wiki', 'gallery']) expect(persistToggleTab(kind)).toBe('general');
		expect(persistToggleTab('dm')).toBeNull();
		expect(persistToggleTab('category')).toBeNull();
		// Every kind that has no Retention section gets it in General instead.
		for (const kind of ['voice', 'forum', 'wiki', 'gallery']) {
			expect(channelSettingsTabs(kind, tr).some((tab) => tab.id === 'retention')).toBe(false);
		}
	});

	test('who manages a room reads the same everywhere', () => {
		expect(accessChoices(OPEN_TO_ALL, [], '', tr).at(-1)?.label).toBe(tr('chset_model.managers_label'));
		expect(tr('chset_model.managers_only_hint')).toBe('Only admins and the owner can change it.');
		expect(modalSource).not.toMatch(/[Oo]wners and admins/);
		expect(modalSource).toContain("{$_('chset_model.managers_label')}");
	});

	test('only owners and admins manage a channel', () => {
		expect(canManageChannel('owner')).toBe(true);
		expect(canManageChannel('admin')).toBe(true);
		expect(canManageChannel('mod')).toBe(false);
		expect(canManageChannel(undefined)).toBe(false);
	});
});

describe('channel settings save rules', () => {
	test('an untouched draft is clean', () => {
		expect(channelDraftDirty(draft(), base)).toBe(false);
	});

	test('a blank name falls back to the current one instead of counting as a change', () => {
		expect(channelDraftDirty(draft({ name: '   ' }), base)).toBe(false);
		expect(channelDraftDirty(draft({ name: 'hello' }), base)).toBe(true);
	});

	test('a lifetime choice, a typed live field or a toggle makes it dirty', () => {
		expect(channelDraftDirty(draft({ retention: null }), base)).toBe(true);
		expect(channelDraftDirty(draft({ liveFields: ['', '10m'] }), base)).toBe(true);
		expect(channelDraftDirty(draft({ liveFields: ['  '] }), base)).toBe(false);
		expect(channelDraftDirty(draft({ forceSpoiler: true }), base)).toBe(true);
		expect(channelDraftDirty(draft({ voiceUserLimit: ' ' }), base)).toBe(false);
	});

	test('turning away announcements off on its own can be saved', () => {
		expect(channelDraftDirty(draft({ afkAnnounce: false }), base)).toBe(true);
		expect(channelDraftDirty(draft({ afkAnnounce: true }), base)).toBe(false);
		// The modal compares it only while the room is live, against the client default (on).
		expect(modalSource).toContain('afkAnnounce: liveActive ? tempAfkAnnounce : true');
		expect(modalSource).toMatch(/afkAnnounce: true\s*\} satisfies ChannelDraftBaseline/);
	});

	test('an unloaded gate never counts as a change', () => {
		expect(channelDraftDirty(draft({ gate: null }), base)).toBe(false);
		expect(channelDraftDirty(draft({ gate: { minRole: 'admin', roleIds: [] } }), { ...base, gate: null })).toBe(false);
		expect(channelDraftDirty(draft({ gate: { minRole: 'admin', roleIds: [] } }), base)).toBe(true);
		expect(channelDraftDirty(draft({ aiSpace: null }), base)).toBe(false);
		expect(channelDraftDirty(draft({ aiSpace: 'human' }), { ...base, aiSpace: null })).toBe(false);
		expect(channelDraftDirty(draft({ aiSpace: 'human' }), base)).toBe(true);
		expect(channelDraftDirty(draft({ announcementAis: null }), base)).toBe(false);
		expect(channelDraftDirty(draft({ announcementAis: [7] }), { ...base, announcementAis: null })).toBe(false);
		expect(channelDraftDirty(draft({ announcementAis: [7] }), base)).toBe(true);
	});

	test('the section list moves with arrows, Home and End', () => {
		const tabs = ['general', 'permissions', 'retention'];
		expect(nextTab(tabs, 'general', 'ArrowDown')).toBe('permissions');
		expect(nextTab(tabs, 'general', 'ArrowUp')).toBe('retention');
		expect(nextTab(tabs, 'permissions', 'End')).toBe('retention');
		expect(nextTab(tabs, 'retention', 'Home')).toBe('general');
		expect(nextTab(tabs, 'general', 'Enter')).toBeNull();
	});
});

describe('ChannelSettingsModal frame (§7.13, §8.9)', () => {
	test('sits on BaseModal lg with a sentence-case title and no native dialogs', () => {
		expect(modalSource).toContain('<BaseModal');
		expect(modalSource).toMatch(/size="lg"/);
		expect(modalSource).not.toMatch(/window\.(alert|confirm|prompt)\(/);
		expect(modalSource).not.toContain('Channel Settings');
		expect(modalSource).not.toMatch(/🔒|&times;/);
	});

	test('sections are a vertical tablist and permission rows wear the seal', () => {
		expect(modalSource).toContain('role="tablist"');
		// Vertical beside the panel; a row (and announced as one) at 640px and under.
		expect(modalSource).toContain("aria-orientation={tabsHorizontal ? 'horizontal' : 'vertical'}");
		expect(modalSource).toContain("window.matchMedia('(max-width: 640px)')");
		expect(modalSource).toContain('w-srow--seal');
		// One meaning per glyph (§6): who can open is "who can see it"; the shield is moderation.
		expect(modalSource).toContain('<Icon name="eye" size={14} />{$_(\'channel_access.col_who\')} {placeName}');
		expect(modalSource).not.toContain('name="shield"');
		expect(modalSource).toContain("retryLabel={$_('chset.retry_lifetime')}");
		expect(tr('chset.retry_lifetime')).toBe('Retry lifetime check');
	});

	test('every section shares one fixed frame, so switching tabs moves nothing', () => {
		expect(modalSource).toMatch(/:global\(\.w-dialog\.channel-settings\)\s*\{\s*height: min\(720px, calc\(100dvh - 64px\)\);/);
		expect(modalSource).toContain('panelClass="channel-settings"');
		expect(modalSource).not.toMatch(/\.cs-panel\s*\{[^}]*min-height/);
	});

	test('Enter in a Lore binding field saves the binding, not the dialog', () => {
		for (const id of ['lore-path', 'lore-branch', 'lore-types']) {
			expect(modalSource).toContain(`id="{uid}-${id}" class="w-field" type="text" on:keydown={handleLoreKeydown}`);
		}
		const handler = modalSource.slice(modalSource.indexOf('function handleLoreKeydown'), modalSource.indexOf('async function removeLoreBinding'));
		expect(handler).toContain('event.preventDefault()');
		expect(handler).toContain('saveLoreBinding()');
	});

	test('the description grows with its text and stays one paragraph', () => {
		expect(modalSource).toMatch(/<textarea\s+id="\{uid\}-description"\s+class="w-field cs-description"/);
		expect(modalSource).toContain('field-sizing: content');
		expect(modalSource).toContain("event.currentTarget.form?.requestSubmit()");
	});

	test('the danger zone uses outlined kit danger buttons and never the seal', () => {
		const danger = modalSource.slice(modalSource.indexOf('cs-danger'), modalSource.indexOf("activeTab === 'permissions'"));
		expect(danger).toContain('w-btn--danger');
		expect(danger).not.toContain('seal');
	});

	test('the sticky tablist rests where it sticks, so it never nudges under the pointer', () => {
		const tabsRule = modalSource.slice(modalSource.indexOf('\t.cs-tabs {'));
		expect(tabsRule).toMatch(/^\t\.cs-tabs \{\s*position: sticky;\s*top: 4px;/);
		expect(modalSource).toMatch(/\.cs-layout \{[^}]*padding-top: 4px;/);
	});

	test('the description grows by hand where field-sizing is missing (WebKit, Firefox)', () => {
		expect(modalSource).toContain("CSS.supports('field-sizing', 'content')");
		expect(modalSource).toContain('use:descriptionFit={tempDescription}');
		expect(modalSource).toMatch(/if \(descriptionGrowsNatively\) return;\s*field\.style\.height = 'auto';/);
	});

	test('away announcements stay on and say so until the server keeps the choice', () => {
		expect(modalSource).toMatch(/<Switch labelledby="\{uid\}-afk-label"[^>]*bind:checked=\{tempAfkAnnounce\} disabled \/>/);
		expect(modalSource).toContain("{$_('chset.afk_hint')}");
		expect(tr('chset.afk_hint')).toContain("Always on for now: this server doesn't keep a per-room choice yet.");
	});
});

describe('a lifetime that could not be read', () => {
	test('a room the person has not opened yet is said to be so', () => {
		expect(retentionProblem(403, 'Channel access denied', false)).toBe('unopened');
	});
	test('other refusals and failures are not blamed on that', () => {
		expect(retentionProblem(403, 'Banned from this channel', false)).toBe('failed');
		expect(retentionProblem(403, 'Channel access denied', true)).toBe('failed');
		expect(retentionProblem(500, 'Channel access denied', false)).toBe('failed');
	});
	test('the screen has its own words for it', () => {
		expect(modalSource).toContain("$_('chset.unopened_title')");
		expect(modalSource).toContain("$_('chset.unopened_text')");
	});
});

describe('listen-only speaker choices', () => {
	const values = (options: { value: string; disabled?: boolean }[]) => options.map((option) => [option.value, Boolean(option.disabled)]);

	test('reads a room the way the server does', () => {
		for (const settings of [undefined, null, {}, { entryMode: 'open' }, { entryMode: 'muted' }]) {
			expect(effectiveListenOnlySpeakers(settings)).toBe('admins');
		}
		// Listen-only with no saved choice: a room from before the setting, which stays strict.
		expect(effectiveListenOnlySpeakers({ entryMode: 'listen_only' })).toBe('owner');
		expect(effectiveListenOnlySpeakers({ entryMode: 'listen_only', listenOnlySpeakers: 'everyone' })).toBe('owner');
		for (const chosen of ['owner', 'admins', 'moderators']) {
			expect(effectiveListenOnlySpeakers({ entryMode: 'listen_only', listenOnlySpeakers: chosen })).toBe(chosen as never);
		}
		expect(effectiveEntryMode({ entryMode: 'somewhere' })).toBe('open');
	});

	test('"only the owner" is the owner\'s to choose and to leave', () => {
		expect(listenOnlySpeakerChoices(tr, true, 'owner').map((option) => option.label)).toEqual(['Only the owner', 'The owner and admins', 'The owner, admins and moderators']);
		expect(values(listenOnlySpeakerChoices(tr, true, 'owner'))).toEqual([['owner', false], ['admins', false], ['moderators', false]]);
		expect(values(listenOnlySpeakerChoices(tr, false, 'admins'))).toEqual([['owner', true], ['admins', false], ['moderators', false]]);
		expect(values(listenOnlySpeakerChoices(tr, false, 'owner'))).toEqual([['owner', true], ['admins', true], ['moderators', true]]);
	});

	test('an admin cannot start or end listen-only while "only the owner" is saved', () => {
		expect(values(entryModeChoices(tr, false, { entryMode: 'open', listenOnlySpeakers: 'owner' }))).toEqual([['open', false], ['muted', false], ['listen_only', true]]);
		expect(values(entryModeChoices(tr, false, { entryMode: 'listen_only' }))).toEqual([['open', true], ['muted', true], ['listen_only', true]]);
		expect(values(entryModeChoices(tr, false, { entryMode: 'listen_only', listenOnlySpeakers: 'admins' }))).toEqual([['open', false], ['muted', false], ['listen_only', false]]);
		expect(values(entryModeChoices(tr, true, { entryMode: 'listen_only' }))).toEqual([['open', false], ['muted', false], ['listen_only', false]]);
	});

	test('changing only one of them can be saved, and only what changed is sent', () => {
		expect(channelDraftDirty(draft({ voiceListenOnlySpeakers: 'moderators' }), base)).toBe(true);
		expect(channelDraftDirty(draft({ voiceEntryMode: 'listen_only' }), base)).toBe(true);
		const build = modalSource.match(/function buildDraftVoiceSettings[\s\S]*?\n\t\}/)?.[0] ?? '';
		expect(build).toContain('if (tempSpeakers !== effectiveListenOnlySpeakers(channel.voiceSettings))');
		expect(build).toContain('next.listenOnlySpeakers = tempSpeakers');
		expect(build).toContain('next.entryMode = tempEntryMode');
	});
});

describe('who can open a room', () => {
	const roles = [{ id: 'community-a', name: 'Bakers' }, { id: 'community-b', name: 'Painters' }];
	const ids = (choices: { id: string }[]) => choices.map((choice) => choice.id);
	const both = { minRole: '', roleIds: ['community-a', 'community-b'] };

	test('typing finds a role, whatever its capitals; a picked one leaves the list', () => {
		expect(ids(accessChoices(OPEN_TO_ALL, roles, ' bak', tr))).toEqual(['community-a']);
		expect(ids(accessChoices(OPEN_TO_ALL, roles, 'zz', tr))).toEqual([]);
		expect(ids(accessChoices(pickAccess(OPEN_TO_ALL, 'community-a'), roles, '', tr))).toEqual(['community-b', 'member', 'moderator', 'admin']);
	});

	test('roles add up; a rank stands alone', () => {
		expect(pickAccess(pickAccess(OPEN_TO_ALL, 'community-a'), 'community-b')).toEqual(both);
		expect(pickAccess(both, 'community-a')).toEqual(both);
		expect(pickAccess(both, 'member')).toEqual({ minRole: 'member', roleIds: [] });
		expect(pickAccess({ minRole: 'admin', roleIds: [] }, 'community-a')).toEqual({ minRole: '', roleIds: ['community-a'] });
	});

	test('staff get in beside any role, so they are shown and not picked', () => {
		const already = accessChoices(both, roles, '', tr).filter((choice) => choice.already);
		expect(ids(already)).toEqual(['moderator', 'admin']);
		expect(accessChoices(OPEN_TO_ALL, roles, '', tr).some((choice) => choice.already)).toBe(false);
	});

	test('taking off the last one opens the room to everybody', () => {
		expect(dropAccess(both, 'community-a')).toEqual({ minRole: '', roleIds: ['community-b'] });
		expect(dropAccess({ minRole: '', roleIds: ['community-b'] }, 'community-b')).toEqual(OPEN_TO_ALL);
		expect(dropAccess({ minRole: 'admin', roleIds: [] }, 'admin')).toEqual(OPEN_TO_ALL);
	});

	test('it reads the server answer, with and without roles', () => {
		const answer = { minRoles: { r1: 'member', r2: 'admin' }, roleIds: { r1: ['community-b', 'community-a'] } };
		expect(sameAccess(roomAccess(answer, 'r1'), both)).toBe(true);
		expect(roomAccess(answer, 'r2')).toEqual({ minRole: 'admin', roleIds: [] });
		expect(roomAccess({ minRoles: {} }, 'r1')).toEqual(OPEN_TO_ALL);
		expect(accessWords(both, roles, tr)).toBe('Bakers, Painters');
		expect(accessWords(OPEN_TO_ALL, roles, tr)).toBe(tr('chset_model.gate_all'));
		expect(pickedAccess({ minRole: '', roleIds: ['community-gone'] }, roles, tr)[0].label).toBe('Deleted role');
	});
});
