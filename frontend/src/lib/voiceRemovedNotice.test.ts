import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { roomLeftByModerator, voiceRemovedText } from './voiceRemovedNotice';
import en from './i18n/locales/en.json';

const t = (id: string, options?: { values?: Record<string, string> }) =>
	(en.calls as Record<string, string>)[id.split('.')[1]].replace(/\{(\w+)\}/g, (_, key) => options?.values?.[key] ?? '');
const read = (path: string) => readFileSync(join(import.meta.dir, path), 'utf8');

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
	test('the socket passes it on and the shell shows it', () => {
		expect(read('socketConnectionCore.ts')).toContain('new CustomEvent(VOICE_REMOVED_EVENT');
		expect(read('components/MainLayout.svelte')).toContain('addEventListener(VOICE_REMOVED_EVENT, announceVoiceRemoval)');
	});
});
