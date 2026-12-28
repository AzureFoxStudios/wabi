import { describe, expect, test } from 'bun:test';
import { cardFace } from './cardFace';

const words = { blocked: 'Blocked', decision: 'Needs a decision', answerBy: (date: string) => `answer by ${date}` };
const card = { status: 'in_progress' as const, checklist: [], blockedReason: null, decision: null };
const step = (done: boolean, id = crypto.randomUUID()) => ({ id, title: 'x', done });

describe('what a card says at a glance', () => {
	test('a card with nothing in the way says nothing extra', () => {
		expect(cardFace(card, words)).toEqual({ signals: [], steps: null });
		expect(cardFace({ ...card, blockedReason: '  ' }, words).signals).toEqual([]);
	});

	test('an obstacle and an open question are two signals, the obstacle first', () => {
		const { signals } = cardFace({ ...card, blockedReason: 'Waiting on keys', decision: { question: 'Go live?', fallback: '', deadlineMillis: null } }, words);
		expect(signals).toEqual([
			{ id: 'blocked', tone: 'danger', word: 'Blocked', text: 'Waiting on keys' },
			{ id: 'decision', tone: 'accent', word: 'Needs a decision', text: 'Go live?' }
		]);
	});

	test('the answer day is the day that was picked', () => {
		const noon = new Date(2027, 0, 5, 12).getTime();
		const { signals } = cardFace({ ...card, decision: { question: 'Go live?', fallback: '', deadlineMillis: noon } }, words, 'en-US');
		expect(signals[0].when).toBe('answer by Jan 5');
	});

	test('steps count what is ticked, not what is written', () => {
		expect(cardFace({ ...card, checklist: [step(true), step(false), step(false)] }, words).steps).toEqual({ done: 1, total: 3 });
	});

	test('finished and set-aside cards are quiet', () => {
		for (const status of ['done', 'scrapped', 'archived'] as const) {
			expect(cardFace({ status, checklist: [step(true)], blockedReason: 'Old', decision: { question: 'Old?', fallback: '', deadlineMillis: null } }, words)).toEqual({ signals: [], steps: null });
		}
	});
});
