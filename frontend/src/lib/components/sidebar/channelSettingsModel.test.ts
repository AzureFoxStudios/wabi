import { describe, expect, test } from 'bun:test';
import {
	FOREVER_VALUE,
	accessChoices,
	accessWords,
	dropAccess,
	FOR_EVERYBODY,
	OPEN_TO_ALL,
	pickAccess,
	pickedAccess,
	roomAccess,
	sameAccess,
	canManageChannel,
	changedSettings,
	channelDraftDirty,
	channelSettingsNote,
	channelSettingsTabs,
	channelSettingsTitle,
	effectiveEntryMode,
	effectiveListenOnlySpeakers,
	entryModeChoices,
	followRoom,
	hasChannelGate,
	isChatLikeKind,
	listenOnlySpeakerChoices,
	liveNumbers,
	nextTab,
	persistToggleTab,
	retentionChoiceFor,
	retentionOptions,
	retentionProblem,
	retentionValue,
	roomFields,
	type ChannelDraft,
	type ChannelDraftBaseline,
	type RoomAccess
} from './channelSettingsModel';
import en from '../../i18n/locales/en.json';
import type { Translate } from '../../i18n/translate';
import type { Channel } from '../../socket-types';
const tr: Translate = (id, options) => String(id.split('.').reduce<unknown>((o, k) => (o as Record<string, unknown> | undefined)?.[k], en) ?? id)
	.replace(/\{(\w+)\}/g, (_, name) => String(options?.values?.[name]));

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
	announcementAis: []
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

	test('a save sends what was changed, and nothing else', () => {
		expect(changedSettings(draft(), base)).toEqual({});
		// Its time, the gate and the live numbers go other ways.
		expect(changedSettings(draft({ retention: '1h', gate: { minRole: 'admin', roleIds: [] }, name: '  ', liveFields: ['10m', ''] }), base)).toEqual({});
		expect(changedSettings(draft({ name: ' hello ', description: '', forceSpoiler: true }), { ...base, description: 'Say hi' })).toEqual({ name: 'hello', description: '', forceSpoiler: true });
	});

	test('a voice limit can be taken away again, and the other voice rules stay out of it', () => {
		const voice = { ...base, voiceUserLimit: '5', voiceForceSolo: true };
		const change = (typed: string) => changedSettings(draft({ voiceUserLimit: typed, voiceForceSolo: true }), voice);
		expect(change('5')).toEqual({});
		expect(change(' ')).toEqual({ voiceSettings: { userLimit: null } });
		expect([change('0'), change('250')]).toEqual([{ voiceSettings: { userLimit: 1 } }, { voiceSettings: { userLimit: 99 } }]);
		expect(changedSettings(draft({ voiceUserLimit: '5', voiceForceSolo: false }), voice)).toEqual({ voiceSettings: { forceSolo: false } });
		expect(changedSettings(draft({ voiceEntryMode: 'listen_only', voiceListenOnlySpeakers: 'owner' }), base)).toEqual({ voiceSettings: { entryMode: 'listen_only', listenOnlySpeakers: 'owner' } });
	});

	test('a field nobody has touched goes on following the room', () => {
		const den = { id: 'v', name: 'den', type: 'voice' } as Channel;
		const opened = roomFields(den);
		// The rules of a voice room come a little later than the room itself.
		const now = roomFields({ ...den, description: 'By the fire', voiceSettings: { userLimit: 5, forceSolo: true } });
		expect(followRoom(opened, opened, now)).toEqual(now);
		const mine = followRoom({ ...opened, voiceUserLimit: '8' }, opened, now);
		expect(mine).toEqual({ ...now, voiceUserLimit: '8' });
		expect(changedSettings({ ...draft(), ...mine }, { ...base, ...now })).toEqual({ voiceSettings: { userLimit: 8 } });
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

describe('a lifetime that could not be read', () => {
	test('a room the person has not opened yet is said to be so', () => {
		expect(retentionProblem(403, 'Channel access denied', false)).toBe('unopened');
	});
	test('other refusals and failures are not blamed on that', () => {
		expect(retentionProblem(403, 'Banned from this channel', false)).toBe('failed');
		expect(retentionProblem(403, 'Channel access denied', true)).toBe('failed');
		expect(retentionProblem(500, 'Channel access denied', false)).toBe('failed');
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

test('the two numbers of a live room are read as they were typed, or it is said that they cannot be', () => {
	for (const [time, liveTtlMs] of [['30 s', 30_000], ['45sec', 45_000], ['10min', 600_000], [' 2H ', 7_200_000], ['1d', 86_400_000]] as const) {
		expect(liveNumbers(time, '')).toEqual({ liveTtlMs });
	}
	for (const time of ['10', '0m', '-5m', '1.5h', 'ten minutes', '5 weeks']) expect(liveNumbers(time, '50')).toEqual({ unclear: 'live_ttl' });
	for (const count of ['0', '-5', '1.000', '1,000', '50 messages']) expect(liveNumbers('10m', count)).toEqual({ unclear: 'live_cap' });
	// Left empty, the room keeps the one it has.
	expect([liveNumbers('', ' 50 '), liveNumbers(' ', '')]).toEqual([{ liveCap: 50 }, {}]);
});

test('a new room in a folder starts for the same people, and everybody is a choice of its own', () => {
	const words = (key: string) => key;
	const ids = (access: RoomAccess, inFolder: boolean) => accessChoices(access, [], '', words, inFolder).map((choice) => choice.id);
	expect(ids(OPEN_TO_ALL, false)).toEqual(['member', 'moderator', 'admin']);
	expect(ids(OPEN_TO_ALL, true)).toEqual([FOR_EVERYBODY, 'member', 'moderator', 'admin']);
	const everybody = pickAccess({ minRole: '', roleIds: ['community-a'] }, FOR_EVERYBODY);
	expect(everybody).toEqual({ minRole: FOR_EVERYBODY, roleIds: [] });
	expect(pickedAccess(everybody, [], words)).toEqual([{ id: FOR_EVERYBODY, label: 'chset_model.gate_all' }]);
	expect(pickAccess(everybody, 'community-a')).toEqual({ minRole: '', roleIds: ['community-a'] });
	expect(dropAccess(everybody, FOR_EVERYBODY)).toEqual(OPEN_TO_ALL);
});
