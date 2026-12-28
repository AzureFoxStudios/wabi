import { expect, test } from 'bun:test';
import { dayNames, minutesOf, questionsFrom, questionsText, timeOf } from './projectRules';

test('a time of the day, there and back', () => {
	expect([minutesOf('08:05'), minutesOf('8:05'), minutesOf('23:59')]).toEqual([485, 485, 1439]);
	for (const bad of ['', '24:00', '8', '08:60', 'noon']) expect(minutesOf(bad)).toBeNull();
	expect(timeOf(485)).toBe('08:05');
});

test('the week begins on Monday, as on the server', () => {
	expect(dayNames('en')).toEqual(['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']);
	expect(dayNames('th', 'long')[0]).toContain('จันทร์');
});

test('questions are one a line, and a star asks for an answer', () => {
	const questions = questionsFrom('What is broken? *\n\n Where? \n*');
	expect(questions).toEqual([{ label: 'What is broken?', required: true }, { label: 'Where?', required: false }]);
	expect(questionsText(questions)).toBe('What is broken? *\nWhere?');
});
