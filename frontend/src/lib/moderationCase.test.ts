import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { caseActionChoices, flaggedKeys, reportRoomLabel } from './moderationCase';
import en from './i18n/locales/en.json';

const t = (id: string) => (id.split('.').reduce<unknown>((node, key) => (node as Record<string, unknown>)?.[key], en) as string) ?? id;
const center = readFileSync(join(import.meta.dir, 'components', 'admin', 'ModerationCenter.svelte'), 'utf8');

describe('what a report offers', () => {
	test('a moderator is not offered the admin-only actions', () => {
		for (const role of ['mod', 'moderator']) {
			expect(caseActionChoices(role).map((choice) => choice.kind)).toEqual(['channel_timeout', 'channel_ban', 'lift_channel_timeout', 'lift_channel_ban']);
		}
	});
	test('admins and the owner keep all of them', () => {
		for (const role of ['admin', 'owner']) expect(caseActionChoices(role)).toHaveLength(6);
	});
	test('a private conversation has no room timeouts or bans', () => {
		// Staff outside the group do not have it in their list: only its id tells.
		const group = 'group-3f6c0b1e-trip';
		expect(caseActionChoices('mod', group, [])).toEqual([]);
		expect(caseActionChoices('mod', group, [{ id: group, name: 'trip', type: 'group' }])).toEqual([]);
		expect(caseActionChoices('admin', 'dm-user-8-user-9', []).map((choice) => choice.kind)).toEqual(['server_ban', 'lift_server_ban']);
	});
	test('the room is shown by name, and never by its internal id', () => {
		const rooms = [{ id: 'ch_1a', name: 'general', type: 'text' }, { id: 'dm-user-1-user-2', name: 'mia', type: 'dm' }];
		expect(reportRoomLabel('ch_1a', rooms, t)).toBe('#general');
		expect(reportRoomLabel('dm-user-1-user-2', rooms, t)).toBe('Private conversation');
		expect(reportRoomLabel('dm-user-8-user-9', [], t)).toBe('Private conversation');
		expect(reportRoomLabel('group-3f6c0b1e-trip', [], t)).toBe('Private conversation');
		// What staff outside the chat get in place of its number, for a word filter's flag.
		for (const hidden of ['dm-hidden', 'group-hidden']) expect(reportRoomLabel(hidden, rooms, t)).toBe('Private conversation');
		expect(reportRoomLabel('ch_99', rooms, t)).toBe('A room that was deleted or that you cannot see');
		expect(center).not.toContain('#{report.channelId}');
	});
	test('a refused post of a bot does not send staff to look for it in the room', () => {
		expect(t(flaggedKeys('msg_1').text)).toContain('Inspect normal channel history');
		expect(t(flaggedKeys('').title)).toBe('Refused post');
		expect(t(flaggedKeys('').text)).toContain('not in the channel');
		expect(center.split('flaggedKeys(report.messageId)').length).toBe(3);
	});
	test('a refused action keeps its reason on screen through the reload after it', () => {
		const apply = center.slice(center.indexOf('async function applyAction'), center.indexOf('async function removeEvidence'));
		const failed = apply.slice(apply.indexOf('catch (cause)'));
		expect(failed.indexOf('await refresh()')).toBeGreaterThan(-1);
		expect(failed.lastIndexOf('error =')).toBeGreaterThan(failed.indexOf('await refresh()'));
	});
	test('the state label sets its own text colour; a shared .status rule once made it unreadable', () => {
		expect(center).toMatch(/\.status\s*\{[^}]*(?<![-\w])color:\s*var\(--w-text\)/);
	});
});
