import { describe, expect, test } from 'bun:test';
import en from '../i18n/locales/en.json';
import { compactStatus } from './officeStatus';

/** The status as the header says it, in English. */
function said(status: string, at: Date, where?: 'device' | 'server') {
	const { key, time } = compactStatus(status, at, where, 'en-GB');
	return key === null ? status : (en.office.state as Record<string, string>)[key.replace('office.state.', '')].replace('{time}', time);
}

describe('office editor header status', () => {
	const at = new Date(2026, 9, 31, 9, 41);

	test('saved and synced states name the time, not the place the tag already names', () => {
		expect(said('Saved on this device', at)).toBe('Saved 09:41');
		expect(said('Synced to this server', at)).toBe('Synced 09:41');
		expect(said('Saving on this device…', at)).toBe('Saving…');
		expect(said('Loading', at)).toBe('Opening…');
	});

	test('a place can be added to the settled states so it survives the collapsed tag', () => {
		expect(said('Saved on this device', at, 'device')).toBe('Saved 09:41 · this device only');
		expect(said('Synced to this server', at, 'server')).toBe('Synced 09:41 · on this server');
		// Local saves of a shared file are not "this device only", and other states are untouched.
		expect(said('Saved on this device', at, 'server')).toBe('Saved 09:41');
		expect(said('Offline · changes saved here', at, 'device')).toBe('Offline · changes saved here');
	});

	test('everything the session can say about itself has its sentence', async () => {
		const source = await Bun.file(new URL('./session.ts', import.meta.url)).text(), line = source.split('\n').filter((one) => /status:|const shared=/.test(one)).join('\n');
		const words = [...new Set([...line.matchAll(/(?:status:|\?|:)'([A-Z][^']+)'/g)].map((one) => one[1]))];
		expect(words.length).toBeGreaterThanOrEqual(8);
		for (const status of words) expect([status, compactStatus(status, at).key]).not.toEqual([status, null]);
	});

	test('words it doesn’t know stay as they are', () => {
		expect(said('Something new', at)).toBe('Something new');
	});
});
