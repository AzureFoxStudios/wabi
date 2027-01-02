/** When people can, in half hours, and which hours fit. Nothing here asks the server or the screen. */
import { DAY, MINUTE } from './meeting';

export const HALF = 30 * MINUTE;
/** One for each half hour: can or can't. */
export type Free = readonly boolean[];
/** The days that were asked about: so many half hours from this moment on. */
export interface Span { firstMillis: number; halves: number }
export interface PersonHours { userId: number; free: Free; utcOffsetMinutes: number }

export const PARTS = ['night', 'morning', 'afternoon', 'evening'] as const;
export type Part = (typeof PARTS)[number];
const PART_HOURS = 6;

/** From today or a week later, in the clock of whoever asks. */
export function spanOf(now: number, startsInDays: number, days: number): Span {
	const today = new Date(now);
	const at = (add: number) => new Date(today.getFullYear(), today.getMonth(), today.getDate() + add).getTime();
	return { firstMillis: at(startsInDays), halves: Math.round((at(startsInDays + days) - at(startsInDays)) / HALF) };
}

export const momentOfHalf = (span: Span, half: number) => span.firstMillis + half * HALF;

/** Some hours of one day, in the reader's clock. `from` up to `to`: the half hours that lie in them whole. Empty when none was asked about or they are over. */
export interface Field { from: number; to: number }
export interface Day { at: number; parts: Record<Part, Field>; hours: Field[] }

export const isEmpty = (field: Field) => field.to <= field.from;

/** The days as the reader's clock cuts them: somebody else's week can begin for them in the middle of a day. */
export function daysOf(span: Span, now: number): Day[] {
	const first = new Date(span.firstMillis);
	const end = momentOfHalf(span, span.halves);
	const earliest = Math.max(0, Math.ceil((now - span.firstMillis) / HALF));
	const days: Day[] = [];
	for (let add = 0; ; add++) {
		const at = (hour: number) => new Date(first.getFullYear(), first.getMonth(), first.getDate() + add, hour).getTime();
		if (at(0) >= end) break;
		const field = (from: number, to: number): Field => {
			const lowest = Math.max(earliest, Math.ceil((at(from) - span.firstMillis) / HALF));
			return { from: lowest, to: Math.max(lowest, Math.min(span.halves, Math.floor((at(to) - span.firstMillis) / HALF))) };
		};
		const parts = Object.fromEntries(PARTS.map((part, n) => [part, field(n * PART_HOURS, (n + 1) * PART_HOURS)])) as Day['parts'];
		if (isEmpty(field(0, 24))) continue;
		days.push({ at: at(0), parts, hours: Array.from({ length: 24 }, (_, hour) => field(hour, hour + 1)) });
	}
	return days;
}

export type Marked = 'all' | 'some' | 'none';
export function markedIn(free: Free, field: Field): Marked {
	const marked = free.slice(field.from, field.to).filter(Boolean).length;
	return marked === 0 ? 'none' : marked === field.to - field.from ? 'all' : 'some';
}

/** A tap: what is not marked whole becomes so, and only then it empties. One press over several fields makes them alike. */
export function pressed(free: Free, fields: readonly Field[]): boolean[] {
	const marks = !fields.every((field) => isEmpty(field) || markedIn(free, field) === 'all');
	return painted(free, fields, marks);
}

export function painted(free: Free, fields: readonly Field[], marks: boolean): boolean[] {
	const after = [...free];
	for (const field of fields) after.fill(marks, field.from, field.to);
	return after;
}

export const halvesFor = (lengthMinutes: number) => Math.max(1, Math.ceil(lengthMinutes / 30));

/** At which half hours these people could begin: they can for the whole length. */
const canBegin = (free: Free, half: number, needed: number) => {
	for (let at = half; at < half + needed; at++) if (!free[at]) return false;
	return true;
};
/** How many could begin at each half hour. */
export function beginners(people: readonly Free[], span: Span, needed: number): number[] {
	return Array.from({ length: span.halves }, (_, half) => people.filter((free) => canBegin(free, half, needed)).length);
}
export const mostIn = (counts: readonly number[], field: Field) => Math.max(0, ...counts.slice(field.from, field.to));

/** Neighbouring starts at which the same people can. */
export interface Offer {
	/** The first and the last half hour at which it can begin. */
	first: number;
	last: number;
	howMany: number;
	/** Empty when the server only tells how many. */
	userIds: number[];
	/** Those for whom it lies between 23 and 7. */
	awkwardFor: number[];
}

const DAY_MINUTES = DAY / MINUTE;
const isAwkward = (startsAt: number, needed: number, utcOffsetMinutes: number) => {
	const minute = (((startsAt / MINUTE + utcOffsetMinutes) % DAY_MINUTES) + DAY_MINUTES) % DAY_MINUTES;
	return minute < 7 * 60 || minute + needed * 30 > 23 * 60;
};

/** Most people first, then the ones nobody has to get up for, then the soonest. */
function inOrder(offers: Offer[]): Offer[] {
	return offers.sort((a, b) => b.howMany - a.howMany || a.awkwardFor.length - b.awkwardFor.length || a.first - b.first);
}

function gathered(span: Span, needed: number, now: number, at: (half: number) => Omit<Offer, 'first' | 'last'>): Offer[] {
	const offers: Offer[] = [];
	let before = '';
	for (let half = Math.max(0, Math.ceil((now - span.firstMillis) / HALF)); half + needed <= span.halves; half++) {
		const one = at(half);
		// Nobody meets alone.
		const same = one.howMany < 2 ? '' : JSON.stringify([one.howMany, one.userIds, one.awkwardFor]);
		if (same && same === before) offers[offers.length - 1].last = half;
		else if (same) offers.push({ first: half, last: half, ...one });
		before = same;
	}
	return inOrder(offers);
}

export function offersOf(people: readonly PersonHours[], span: Span, lengthMinutes: number, now: number): Offer[] {
	const needed = halvesFor(lengthMinutes);
	return gathered(span, needed, now, (half) => {
		const there = people.filter((person) => canBegin(person.free, half, needed));
		const awkward = there.filter((person) => isAwkward(momentOfHalf(span, half), needed, person.utcOffsetMinutes));
		return { howMany: there.length, userIds: there.map((person) => person.userId), awkwardFor: awkward.map((person) => person.userId) };
	});
}

/** The same when the server only tells how many could begin at each half hour. */
export function offersByNumber(counts: readonly number[], span: Span, lengthMinutes: number, now: number): Offer[] {
	return gathered(span, halvesFor(lengthMinutes), now, (half) => ({ howMany: counts[half] ?? 0, userIds: [], awkwardFor: [] }));
}

/** As the server keeps them: eight half hours in a byte, the first one lowest. */
export function packed(free: Free): string {
	const bytes = new Uint8Array(Math.ceil(free.length / 8));
	free.forEach((can, half) => { if (can) bytes[half >> 3] |= 1 << (half & 7); });
	return btoa(String.fromCharCode(...bytes));
}
export function unpacked(text: string, halves: number): boolean[] {
	let bytes = '';
	try { bytes = atob(text); } catch { /* Then nothing is marked. */ }
	return Array.from({ length: halves }, (_, half) => !!((bytes.charCodeAt(half >> 3) || 0) & (1 << (half & 7))));
}

/** A week as somebody usually can, by weekday and half hour of their own clock. It stays on the device. */
const WEEK = 7 * 48;
const weekHalf = (at: number) => { const day = new Date(at); return day.getDay() * 48 + day.getHours() * 2 + (day.getMinutes() >= 30 ? 1 : 0); };
/** What was not asked about stays as it was known before. */
export function usualWeek(free: Free, span: Span, before: string | null): string {
	const week = unpacked(before ?? '', WEEK);
	// With two weeks asked about, the first says how it usually is.
	for (let half = Math.min(span.halves, WEEK) - 1; half >= 0; half--) week[weekHalf(momentOfHalf(span, half))] = !!free[half];
	return packed(week);
}
export function asUsual(week: string | null, span: Span, now: number): boolean[] {
	const usual = unpacked(week ?? '', WEEK);
	return Array.from({ length: span.halves }, (_, half) => momentOfHalf(span, half) >= now && usual[weekHalf(momentOfHalf(span, half))]);
}
