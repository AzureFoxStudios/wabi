import { describe, expect, test } from 'bun:test';
import { checksFrom, checksText, isPicture, picturePair, placeFrom, type ReviewItem } from './projectReviews';

const item = (link: string, role: ReviewItem['role'] = 'reference'): ReviewItem => ({ label: 'x', role, link, lore: null });

describe('what a review points at', () => {
	test('a web address, or a file with its revision and lines', () => {
		expect(placeFrom(' https://example.org/a?b=1 ')).toEqual({ label: 'example.org', role: 'reference', link: 'https://example.org/a?b=1', lore: null });
		expect(placeFrom('src/my shed.rs@r12:4-9')?.lore).toEqual({ path: 'src/my shed.rs', revision: 'r12', startLine: 4, endLine: 9 });
		expect(placeFrom('plan.txt:7')?.lore).toEqual({ path: 'plan.txt', revision: '', startLine: 7, endLine: null });
		for (const bad of ['', 'just words', '../secret.txt', '/etc/passwd', 'a.txt:9-3', 'a.txt:0', 'javascript:alert(1)', 'C:\\a.txt']) expect(placeFrom(bad)).toBeNull();
	});
	test('only a picture of this server is drawn, and a pair needs both sides', () => {
		expect(isPicture(item('/uploads/a.PNG'))).toBe(true);
		for (const other of ['https://example.org/a.png', '/uploads/a.pdf', '/uploads/a.png?x=1', '']) expect(isPicture(item(other))).toBe(false);
		const [before, after] = [item('/uploads/a.png', 'before'), item('/uploads/b.png', 'after')];
		expect(picturePair([after, before])).toEqual({ before, after });
		expect(picturePair([before, item('https://example.org/b.png', 'after')])).toBeNull();
	});
	test('checks are one a line, there and back', () => {
		const checks = [...checksFrom('Measured\n\n Counted ', 'passed'), ...checksFrom('Rain', 'not_run')];
		expect(checks.map((check) => check.name)).toEqual(['Measured', 'Counted', 'Rain']);
		expect(checksText(checks, 'passed')).toBe('Measured\nCounted');
		// The note of an AI's check stays a note when the work comes back for another round.
		const long = [{ name: 'Tests', result: 'passed' as const, note: 'x'.repeat(300) }];
		expect(checksFrom(checksText(long, 'passed'), 'passed', long)).toEqual(long);
	});
});
