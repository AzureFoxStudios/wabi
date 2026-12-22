import { expect, test } from 'bun:test';
import { get } from 'svelte/store';
import en from './i18n/locales/en.json';
import { createCallJoinTracker } from './callJoinState';
import { requestVoiceAdmission } from './voiceAdmission';
import { VoiceTimeoutError, voiceTimeoutText } from './voiceTimeout';

const t = ((id: string, options?: { values?: Record<string, string> }) =>
	(en.voice_rules as Record<string, string>)[id.split('.')[1]].replace(/\{(\w+)\}/g, (_, key) => options?.values?.[key] ?? '')) as never;

test('the person reads why, and until when in their own time', () => {
	const refused = voiceTimeoutText('refused', '2026-12-22T15:30:00Z', t, 'en-US');
	expect(refused).toContain('timed out');
	expect(refused).toContain(new Date('2026-12-22T15:30:00Z').toLocaleString('en-US', { month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit' }));
	expect(voiceTimeoutText('removed', null, t, 'en-US')).toContain('once staff end it');
	expect(refused + voiceTimeoutText('removed', '2026-12-22T15:30:00Z', t, 'en-US')).not.toMatch(/later|\{/);
});

test('a refused join carries the end of the timeout, and leaves no Retry behind', async () => {
	const handlers = new Map<string, (reply: unknown) => void>();
	const socket = {
		id: 's', connected: true,
		on: (event: string, fn: (reply: unknown) => void) => handlers.set(event, fn),
		off: () => {},
		emit: (_event: string, data: { requestId: string; channelId: string }) => queueMicrotask(() => handlers.get('voice-channel-error')?.({
			channelId: data.channelId, requestId: data.requestId, code: 'timed_out', error: 'raw', until: '2026-12-22T15:30:00Z'
		}))
	};
	const joins = createCallJoinTracker();
	let caught: unknown;
	const joined = await joins.run('room', 'join', async () => {
		try { await requestVoiceAdmission(socket as never, 'room', false, async () => {}); }
		catch (error) { caught = error; throw error; }
	});
	expect(joined).toBe(false);
	expect(caught).toBeInstanceOf(VoiceTimeoutError);
	expect((caught as VoiceTimeoutError).until).toBe('2026-12-22T15:30:00Z');
	expect(get(joins.attempts)).toEqual({});
});
