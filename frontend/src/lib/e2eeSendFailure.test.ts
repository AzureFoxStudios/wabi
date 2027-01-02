/**
 * A failed encrypted send or edit says what happened in plain words. It never repeats the raw
 * error, never says "E2EE", and never makes a claim the contract forbids (§9.2).
 */
import { expect, test } from 'bun:test';
import { addMessages, init } from 'svelte-i18n';
import { E2eeUnansweredError, deviceGetsNoKey, encryptionFailureText } from './e2eeSendFailure';
import en from './i18n/locales/en.json';

addMessages('en', en as never);
init({ fallbackLocale: 'en', initialLocale: 'en' });

// Every error e2ee.ts can throw on the send or edit path, word for word.
const THROWN = [
	'This client does not provide WebCrypto required for E2EE.',
	'Sign in with a registered account to use E2EE.',
	'E2EE requires a registered account.',
	'This client cannot persist E2EE key material locally.',
	'Your session expired. Sign in again before using E2EE.',
	'Every participant must open an updated Wabi client before E2EE can start. Missing E2EE devices for user IDs: 4, 9',
	'Encryption is pending. Wait for participants to prepare their devices, or explicitly choose server-readable messages.',
	'Confirm server-readable messages on your own device before sending.',
	'New or changed E2EE devices require verification before rekeying.',
	'A previously known E2EE device changed identity keys. Wabi refused the change.',
	'A new participant device needs verification before Wabi can rotate this room key.',
	'Room-key signature verification failed. Wabi refused the key.',
	'Invalid E2EE room key length.',
	'E2EE request failed (429).',
	'Failed to fetch',
	'signal timed out',
	'Unexpected end of JSON input',
	'E2EE devices are limited to 8 active devices per account',
	'Encryption is pending. It starts when this conversation is opened.',
	'Encryption has to start again, and only a person starts it: there is a button in the conversation.',
	'The last E2EE epoch here is 4. Refresh before making a new room key.'
];

test('no thrown message is ever shown as it is, and none says E2EE', () => {
	for (const what of ['message', 'edit'] as const) {
		for (const raw of [...THROWN, '', 'something unexpected']) {
			const text = encryptionFailureText(new Error(raw), what);
			expect(text).not.toContain('E2EE');
			expect(text.toLowerCase()).not.toMatch(/end-to-end|operator-blind|\bsecure\b|verified/);
			if (raw) expect(text).not.toContain(raw);
			expect(text).toContain(what === 'message' ? 'Nothing was sent.' : 'The message was not changed.');
		}
	}
});

test('each cause gets its own plain sentence', () => {
	const say = (raw: string) => encryptionFailureText(new Error(raw), 'message');
	expect(say(THROWN[0])).toContain('the address starts with http');
	expect(say(THROWN[1])).toContain('registered account');
	expect(say(THROWN[4])).toContain('Your session ended');
	expect(say(THROWN[3])).toContain('can’t keep encryption keys');
	expect(say(THROWN[5])).toContain('Some devices aren’t ready yet');
	expect(say(THROWN[6])).toContain('Encryption pending');
	expect(say(THROWN[7])).toContain('Confirm server-readable');
	expect(say(THROWN[8])).toContain('A device in this conversation changed');
	expect(say(THROWN[9])).toContain('A device in this conversation changed');
	expect(say(THROWN[12])).toBe('This message couldn’t be sent with experimental encryption. Nothing was sent.');
	for (const raw of THROWN.slice(13, 17)) expect(say(raw)).toBe('Couldn’t check who can read this conversation. Nothing was sent. Try again.');
	expect(say(THROWN[17])).toBe('This device has no key yet: 8 other devices of your account have one, and that is the most. Remove one you no longer use in Settings › Privacy & security › This device. Nothing was sent.');
	expect(say(THROWN[18])).toBe('Encryption starts once somebody opens this conversation. Nothing was sent. Open it, then try again.');
	expect(say(THROWN[19])).toBe('Encryption has to start again in this conversation. Nothing was sent. Open it and press the button there, then try again.');
	expect(encryptionFailureText('not an error object', 'edit')).toBe('This edit couldn’t be saved with experimental encryption. The message was not changed.');
});

test('when nobody could say who reads along, that is what the person hears, in whatever words the server refused', () => {
	const say = (raw: unknown) => encryptionFailureText(new E2eeUnansweredError(raw), 'message');
	const unknown = 'Couldn’t check who can read this conversation. Nothing was sent. Try again.';
	for (const raw of ['Rate limit exceeded. Please slow down.', 'Too many requests', 'Internal server error', 'The answer does not say whether this conversation is encrypted.']) expect(say(new Error(raw))).toBe(unknown);
	expect(say(undefined)).toBe(unknown);
	expect(say(new Error(THROWN[4]))).toContain('Your session ended');
});

test('a device that gets no key is told from a line that dropped', () => {
	const noKey = [THROWN[0], THROWN[3], THROWN[17]];
	for (const raw of [...THROWN, 'The operation timed out.']) expect([raw, deviceGetsNoKey(new Error(raw))]).toEqual([raw, noKey.includes(raw)]);
	expect(deviceGetsNoKey(undefined)).toBe(false);
});
