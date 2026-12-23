import { describe, expect, test } from 'bun:test';
import { revisionDays } from './revisionDays';

const at = (iso: string) => new Date(iso).getTime();
const revision = (hash: string, timestamp: number) => ({ hash, message: hash, authorId: 1, timestamp });

describe('the activity timeline', () => {
	const now = new Date('2026-12-23T12:00:00');

	test('reads seconds and milliseconds as the same moment', () => {
		const ms = at('2026-12-22T09:30:00');
		const days = revisionDays([revision('seconds', ms / 1000), revision('millis', ms)], now);
		expect(days.length).toBe(1);
		expect(days[0].key).toBe(new Date(ms).toDateString());
		expect(days[0].rows.length).toBe(2);
	});

	test('groups by day, newest first, and names the year only when it is another one', () => {
		const days = revisionDays([
			revision('old', at('2025-03-04T10:00:00') / 1000),
			revision('morning', at('2026-12-22T08:00:00') / 1000),
			revision('evening', at('2026-12-22T20:00:00') / 1000)
		], now);
		expect(days.map((day) => day.rows.map((row) => row.revision.hash))).toEqual([['evening', 'morning'], ['old']]);
		expect(days[0].label).not.toContain('2026');
		expect(days[1].label).toContain('2025');
	});

	test('leaves out a revision without a usable date', () => {
		expect(revisionDays([revision('none', 0), revision('bad', Number.NaN)], now)).toEqual([]);
	});
});
