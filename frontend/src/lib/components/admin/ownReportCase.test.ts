import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { registerSvelteServerPlugin } from '../../../../test/svelteServerPlugin';
import { caseControlsShown, caseOpenToViewer } from '$lib/reportHandling';
import en from '$lib/i18n/locales/en.json';
import es from '$lib/i18n/locales/es.json';
import th from '$lib/i18n/locales/th.json';

registerSvelteServerPlugin();
(await import('$lib/i18n')).initI18n();
const { render } = await import('svelte/server');
const { default: OwnReportCase } = await import('./OwnReportCase.svelte');

test('only the server’s mark closes a case to the reader', () => {
	expect(caseOpenToViewer({ aboutYou: true })).toBe(false);
	for (const report of [{}, { aboutYou: false }]) expect(caseOpenToViewer(report)).toBe(true);
	expect(caseControlsShown({ aboutYou: true }, true)).toBe(false);
});

test('the closed view draws the reason, the status and the note, and nothing to press', () => {
	const { body } = render(OwnReportCase as any, { props: { status: 'open', reason: 'spam' } });
	const text = body.replace(/<!--.*?-->/g, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
	expect(text).toBe(`${en.mod.status_open} spam ${en.mod.own_case_note}`);
	expect(body).not.toMatch(/<(button|textarea|input|select|blockquote)/);
});

test('the inbox hands such a case to the closed view before it draws anything of it', () => {
	const inbox = readFileSync(new URL('./ModerationCenter.svelte', import.meta.url), 'utf8');
	const queue = inbox.slice(inbox.indexOf('{#each reports as report'));
	expect(queue.indexOf('{#if !caseOpenToViewer(report)}')).toBeGreaterThan(0);
	expect(queue.indexOf('{#if !caseOpenToViewer(report)}')).toBeLessThan(queue.indexOf('<article'));
	expect(queue).toContain('<OwnReportCase status={report.status} reason={report.reason} />');
	for (const other of [es, th]) {
		expect(other.mod.own_case_note).toBeTruthy();
		expect(other.mod.own_case_note).not.toBe(en.mod.own_case_note);
	}
});
