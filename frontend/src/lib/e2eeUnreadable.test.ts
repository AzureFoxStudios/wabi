import { expect, test } from 'bun:test';
import {
	FAILED_CHECK_TEXT, NO_KEY_NOTICE, NO_KEY_TEXT, E2eeNoKeyError, unreadableDetail,
	classifyUnreadable, hasNoKeyMessages, unreadableMessageText,
} from './e2eeUnreadable';

test('no key is what the client knows: it has none for this message, or this device gets none at all', () => {
	expect(classifyUnreadable(new E2eeNoKeyError('x'))).toBe('no-key');
	expect(classifyUnreadable(new Error('E2EE devices are limited to 8 active devices per account'))).toBe('no-key');
	expect(classifyUnreadable(new Error('This client cannot persist E2EE key material locally.'))).toBe('no-key');
	expect(classifyUnreadable(new Error('E2EE request failed (503).'))).toBe('failed-check');
	expect(classifyUnreadable(new Error('This device does not have the historical E2EE key for that message epoch.'))).toBe('failed-check');
	expect(classifyUnreadable('anything else')).toBe('failed-check');
});

test('the conversation notice appears only when a no-key message is present', () => {
	expect(hasNoKeyMessages([])).toBe(false);
	expect(hasNoKeyMessages([{}, { e2eeUnreadable: 'failed-check' }])).toBe(false);
	expect(hasNoKeyMessages([{}, { e2eeUnreadable: 'no-key' }])).toBe(true);
});

test('wording keeps to what the client knows', () => {
	const all = [NO_KEY_TEXT, FAILED_CHECK_TEXT, NO_KEY_NOTICE.title, NO_KEY_NOTICE.text, unreadableDetail('no-key'), unreadableDetail('failed-check')];
	for (const text of all) {
		const lower = text.toLowerCase();
		expect(lower).not.toContain('end-to-end');
		expect(lower).not.toContain('e2ee');
		expect(lower).not.toMatch(/operator|server can.?t|only you/);
		// frontend/AGENTS.md: member UI never says "verified", and the one
		// phrase for this feature is "experimental encryption".
		expect(lower).not.toContain('verified');
		if (/encrypt/.test(lower)) expect(lower).toContain('experimental encryption');
	}
	// A row is one short line and does not restate the conversation's privacy state: the
	// colophon says it once per screen, and the notice names it once when a key is missing.
	expect(unreadableMessageText('no-key')).not.toMatch(/encrypt/i);
	expect(unreadableMessageText('failed-check')).not.toMatch(/encrypt/i);
	expect(NO_KEY_NOTICE.text).toContain('experimental encryption');
	// possibilities, never a stated cause or a promise of recovery elsewhere
	expect(NO_KEY_NOTICE.text).toContain('can happen');
	expect(NO_KEY_NOTICE.text).toContain('can’t tell whether another device');
});
