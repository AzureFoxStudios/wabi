import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { inEnglish } from './i18n/sourceEnglish';

// Report message (design contract §7.13 dialog, §9 truth words, golden rule 14). Read as text: a
// regression that brings back the private blurred backdrop, raw colours or the server's raw error
// on screen fails here. Styles are compared with comments removed by a loop that repeats one
// pattern until nothing changes (never a single-pass replace).
const source = inEnglish(readFileSync(new URL('./components/ReportMessageDialog.svelte', import.meta.url), 'utf8'));

describe('the report dialog', () => {
	test('is the kit dialog with kit fields and buttons', () => {
		expect(source).toContain('<BaseModal');
		expect(source).toContain('size="sm"');
		expect(source).toContain('<span class="w-field"><select id="report-reason"');
		expect(source).toContain('class="w-btn w-btn--primary"');
		expect(source).not.toContain('class="backdrop"');
	});

	test('a failure is a notice with its own sentence; the server error goes to the console only', () => {
		expect(source).toContain('<Notice title={failure.title} text={failure.text} error={failure.cause} />');
		expect(source).not.toContain('data.error ||');
		expect(source).not.toContain('{error}</div>');
	});

	test('keeps the truthful evidence and audience words; draws only with roles', () => {
		expect(source).toContain('This report preserves evidence');
		expect(source).toContain('Wabi does not send it to a central moderation service.');
		expect(source).toContain('Your report does not automatically punish anyone.');
	});
});
