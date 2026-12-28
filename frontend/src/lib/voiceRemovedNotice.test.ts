import { describe, expect, test } from 'bun:test';
import { roomLeftByModerator, voiceRemovedText } from './voiceRemovedNotice';
import en from './i18n/locales/en.json';

const t = (id: string, options?: { values?: Record<string, string> }) =>
	(en.calls as Record<string, string>)[id.split('.')[1]].replace(/\{(\w+)\}/g, (_, key) => options?.values?.[key] ?? '');

describe('being removed from a voice room', () => {
	test('a moderator removal is told apart from a breakout room closing', () => {
		expect(roomLeftByModerator({ channelId: 'ch_v', userId: 'user-7' })).toBe('ch_v');
		expect(roomLeftByModerator({ channelId: 'ch_v' })).toBeNull();
		expect(roomLeftByModerator(undefined)).toBeNull();
	});
	test('the person reads one plain sentence with the room name, never an id', () => {
		expect(voiceRemovedText('ch_v', [{ id: 'ch_v', name: 'lounge' }], t)).toBe('A moderator removed you from the voice room lounge.');
		expect(voiceRemovedText('ch_v', [], t)).toBe('A moderator removed you from the voice room.');
	});
});
