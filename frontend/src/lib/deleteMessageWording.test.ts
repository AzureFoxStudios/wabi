import { expect, test } from 'bun:test';
import en from './i18n/locales/en.json';
import es from './i18n/locales/es.json';
import th from './i18n/locales/th.json';

/** What the server does with the files is in `upload_uses.rs`; its tests hold that side. */
test('the delete confirm promises no more than the server does', () => {
	const confirm = en.messages.confirm.delete_message_with_uploads;
	for (const words of ['stop opening', 'something else still uses', 'did not upload in this room', 'owner turned that on, they can', 'open report', 'backups stay']) expect(confirm).toContain(words);
	expect(confirm).not.toMatch(/deletes the files|permanent/i);
	expect(en.context_menu.delete_message_uploads_hint).not.toMatch(/delete|erase/i);
	for (const words of [es, th]) {
		expect(words.messages.confirm.delete_message_with_uploads).toContain('{count}');
		expect(words.messages.confirm.delete_message_with_uploads).not.toBe(confirm);
	}
});

test('the owner reads what cannot be undone and what stays before turning the erase on', () => {
	expect(`${en.erase_files.hint} ${en.erase_files.warning}`).toMatch(/below them.*still uses.*open report.*cannot be brought back.*Backups.*before you turn this on/s);
	expect(en.erase_files.off).toContain('stay on this server’s disk');
});
