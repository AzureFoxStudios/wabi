import { expect, test } from 'bun:test';
import { limitName, limitWindow, loadAiLimits } from './aiLimits';

const window = (id: string, windowMinutes: number | null) => ({ id, windowMinutes, leftPercent: 5, resetsAtMillis: null });

test('windows are named by their length, and by the model when they count for one only', () => {
	expect(limitWindow(window('primary', 300))).toEqual({ key: 'hours', hours: 5, model: '' });
	expect(limitWindow(window('seven_day_fable', 10_080))).toEqual({ key: 'week', hours: 168, model: 'fable' });
	expect(limitWindow(window('credits', null))).toEqual({ key: 'other', hours: 0, model: 'credits' });
	expect([limitName('claudeAgent'), limitName('new-ai')]).toEqual(['Claude', 'new-ai']);
});

test('an answer that is no answer reads as unknown', async () => {
	const answer = (status: number, body: string) => (async () => new Response(body, { status })) as unknown as typeof fetch;
	expect(await loadAiLimits('https://w', 't', answer(404, '{}'))).toBeNull();
	expect(await loadAiLimits('https://w', 't', answer(200, '<html>'))).toBeNull();
	expect(await loadAiLimits('https://w', 't', answer(200, '{"providers":[],"computerConnected":false}'))).toEqual({ providers: [], computerConnected: false });
});
