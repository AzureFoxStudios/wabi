/** What a question says about itself, the same on its card, on the line and over the week to mark. */
import { derived } from 'svelte/store';
import { _, currentLocale } from '$lib/i18n';
import { HALF } from './hours';
import { nameOfPerson } from './names';
import type { Question } from './question';

export const lengthWords = (minutes: number, words: (key: string, options?: { values: Record<string, number> }) => string): string =>
	minutes < 60 ? words('meet.minutes', { values: { n: minutes } }) : minutes === 60 ? words('meet.one_hour') : words('meet.hours', { values: { n: Math.round(minutes / 6) / 10 } });

export const listOf = derived(currentLocale, ($locale) => {
	const list = new Intl.ListFormat($locale ?? undefined, { type: 'conjunction' });
	return (names: string[]) => list.format(names);
});
const NAMES = 4;
/** "1 hour with Ana and Nok": whoever asked and whom they asked, without the reader. */
export const withWhom = derived([nameOfPerson, listOf, _], ([$name, $list, $_]) => (question: Question) => {
	const length = lengthWords(question.lengthMinutes, $_);
	if (!question.askedUserIds.length) return $_('meet.length_with_all', { values: { length } });
	const names = [question.createdByUserId, ...question.askedUserIds].map((id) => $name(id)).filter((name) => name !== $_('meet.you'));
	return $_('meet.length_with', { values: { length, names: $list(names.length > NAMES ? [...names.slice(0, NAMES - 1), $_('meet.more_people', { values: { n: names.length - NAMES + 1 } })] : names) } });
});
/** "Sun, Jan 3 – Sat, Jan 9" */
export const daysWords = (span: { firstMillis: number; halves: number }, locale: string | undefined): string => {
	const day = new Intl.DateTimeFormat(locale, { weekday: 'short', day: 'numeric', month: 'short' });
	return [...new Set([day.format(span.firstMillis), day.format(span.firstMillis + span.halves * HALF - 1)])].join(' – ');
};
