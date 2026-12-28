import { describe, expect, test } from 'bun:test';
import { countLabels, hasLabels, labelColor, labelsAsSaved, labelsOf, uniqueLabels } from './forumLabels';

const thread = (category: string | undefined, ...tags: string[]) => ({ category, tags });

describe('forum labels', () => {
	test('a thread from before labels shows its category and tags, once each', () => {
		expect(labelsOf(thread('Bug', 'phone', 'bug', ' '))).toEqual(['Bug', 'phone']);
		expect(labelsOf(thread(undefined))).toEqual([]);
	});

	test('what is saved reads back the same, and no labels clear the category', () => {
		for (const labels of [['Bug', 'Phone', 'Sound'], ['Bug'], []]) {
			const saved = labelsAsSaved(labels);
			expect(labelsOf(saved)).toEqual(labels);
		}
		expect(labelsAsSaved([])).toEqual({ category: '', tags: [] });
		expect(uniqueLabels(['  Show   and tell ', 'show and tell'])).toEqual(['Show and tell']);
	});

	test("staff's labels come first in their order, the rest by how often they are used", () => {
		const set = [{ name: 'Ideas', about: 'What should change.' }, { name: 'Bug', about: '' }];
		const threads = [thread('bug'), thread('Phone'), thread('Sound', 'Bug'), thread('Sound')];
		expect(countLabels(set, threads)).toEqual([
			{ name: 'Ideas', about: 'What should change.', count: 0 },
			{ name: 'Bug', about: '', count: 2 },
			{ name: 'Sound', about: '', count: 2 },
			{ name: 'Phone', about: '', count: 1 }
		]);
	});

	test('two chosen labels show threads that carry both', () => {
		expect(hasLabels(thread('Bug', 'Phone'), ['phone', 'Bug'])).toBe(true);
		expect(hasLabels(thread('Bug'), ['Phone', 'Bug'])).toBe(false);
		expect(hasLabels(thread(undefined), [])).toBe(true);
	});

	test('a label has one colour, however it is written', () => {
		expect(labelColor('Bug')).toBe(labelColor(' bug '));
	});
});
