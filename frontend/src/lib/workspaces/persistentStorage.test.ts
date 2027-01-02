import { expect, test } from 'bun:test';
import en from '../i18n/locales/en.json';
import { requestPersistence } from './persistentStorage';

test('already persistent storage is kept without asking again', async () => {
	let asked = false;
	expect(await requestPersistence({ persisted: async () => true, persist: async () => { asked = true; return true; } })).toBe('kept');
	expect(asked).toBe(false);
});

test('asks once when not yet persistent, and reports the answer honestly', async () => {
	expect(await requestPersistence({ persisted: async () => false, persist: async () => true })).toBe('kept');
	expect(await requestPersistence({ persisted: async () => false, persist: async () => false })).toBe('not_guaranteed');
	expect(await requestPersistence({ persist: async () => true })).toBe('kept');
});

test('a browser without the API, or one that throws, is unknown, never an error', async () => {
	expect(await requestPersistence(null)).toBe('unknown');
	expect(await requestPersistence({})).toBe('unknown');
	expect(await requestPersistence({ persist: async () => { throw new Error('denied'); } })).toBe('unknown');
});

test('the message never claims more than was learned', () => {
	const said = en.office.state;
	expect(said.kept).toContain('agreed to keep it');
	expect(said.not_guaranteed).toContain('may clear it');
	expect(said.unknown).not.toContain('agreed');
	for (const result of ['kept', 'not_guaranteed', 'unknown'] as const) expect(said[result].startsWith('Saved in this browser on this device only.')).toBe(true);
});
