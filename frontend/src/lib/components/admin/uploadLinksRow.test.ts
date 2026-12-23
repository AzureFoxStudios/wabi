import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Glob } from 'bun';
import { lifetimeRange, needsStepUp, readUploadLinks, saveFailure, validateLinkHours } from './uploadLinksRow';

const LIB = join(import.meta.dir, '../../');
const words = (language: string) => JSON.parse(readFileSync(join(LIB, `i18n/locales/${language}.json`), 'utf8')).upload_links as Record<string, string>;
const answer = (over: Record<string, unknown> = {}) => ({
	config: { plainLinksWork: true, linkHours: 12, changedBy: 7, changedAt: '2026-12-23T00:00:00Z' },
	linkHoursBounds: { min: 1, max: 168, default: 12 }, fileState: 'ok', plainLinkRequestsSinceStart: 3,
	lastPlainLinkRequestAt: '2026-12-23T00:00:00Z', countingSince: '2026-12-22T00:00:00Z', ...over
});

describe('the settings for file links', () => {
	test('the server says what holds; anything else is not known', () => {
		expect(readUploadLinks(answer())).toEqual({
			plainLinksWork: true, linkHours: 12, bounds: { min: 1, max: 168, default: 12 }, fileState: 'ok', plainRequests: 3,
			lastPlainRequestAt: '2026-12-23T00:00:00Z', countingSince: '2026-12-22T00:00:00Z', changedBy: 7, changedAt: '2026-12-23T00:00:00Z'
		});
		expect(readUploadLinks(answer({ fileState: 'malformed' }))?.fileState).toBe('malformed');
		// A state this app has no word for is the worst one, never "ok".
		for (const fileState of ['unreadable', 'something new', undefined]) expect(readUploadLinks(answer({ fileState }))?.fileState).toBe('unreadable');
		for (const broken of [null, {}, { config: {} }, answer({ config: { plainLinksWork: 'yes', linkHours: 12 } }), answer({ linkHoursBounds: null })]) {
			expect(readUploadLinks(broken)).toBeNull();
		}
	});

	test('only what opens files further asks for the password', () => {
		const now = { plainLinksWork: false, linkHours: 12 };
		expect(needsStepUp(now, { plainLinksWork: true })).toBe(true);
		expect(needsStepUp({ ...now, plainLinksWork: true }, { plainLinksWork: false })).toBe(false);
		expect(needsStepUp(now, { linkHours: 24 })).toBe(true);
		expect(needsStepUp(now, { linkHours: 1 })).toBe(false);
		expect(needsStepUp(now, { linkHours: 12 })).toBe(false);
	});

	test('the lifetime is a whole number the server takes', () => {
		const bounds = { min: 1, max: 168 };
		for (const no of [0, 169, 2.5, '', ' ', '1e2', '-3', null]) expect(validateLinkHours(no, bounds)).toBeNull();
		expect([1, '168', ' 12 '].map((yes) => validateLinkHours(yes, bounds))).toEqual([1, 168, 12]);
		expect(lifetimeRange(12)).toEqual({ from: 6, to: 12 });
		expect(lifetimeRange(1)).toEqual({ from: 0.5, to: 1 });
	});

	test('what a failed save says', () => {
		expect(saveFailure({ stage: 'stepup', status: 401 })).toBe('wrong_password');
		expect(saveFailure({ status: 403 })).toBe('refused');
		expect(saveFailure({ status: 503 })).toBe('unsure');
		expect(saveFailure(new Error('no network'))).toBe('unsure');
	});
});

describe('the words', () => {
	test('turning it off names who stops seeing files, and nothing is promised that is not so', () => {
		const en = words('en');
		expect(en.confirm_off).toMatch(/Desktop apps that are not updated.*bots/);
		expect(en.hours_label).toStartWith('Longest');
		expect(en.truth).toContain('Rooms are not checked');
		expect(en.truth).toContain('Whoever runs the server can read stored files');
		expect(en.truth).toContain('for whoever holds it');
		for (const language of ['en', 'es', 'th']) expect(Object.keys(words(language))).toEqual(Object.keys(en));
	});

	test('the control is in one place', async () => {
		const users: string[] = [];
		for await (const path of new Glob('**/*.svelte').scan(LIB)) if (readFileSync(join(LIB, path), 'utf8').includes('<UploadLinksRow')) users.push(path);
		expect(users).toEqual(['components/admin/StorageCenter.svelte']);
	});
});
