import { expect, test } from 'bun:test';
import {
	E2EE_READING_TEXT, displayTextForMessage, isE2eeObserved, keepE2eeRead, rememberE2eeRead
} from './e2eeEnvelope';

const envelope = 'wabi-e2ee-v1:{"v":1,"room":"dm-user-1-user-2"}';
const serverCopy = () => ({ id: 'm1', text: envelope, type: 'text', reactions: { a: ['u1'] } });

test('a server copy of a message already read keeps its text', () => {
	const read = rememberE2eeRead({ id: 'm1', text: 'hello', type: 'text' }, envelope, { text: 'hello', e2ee: true });
	const kept = keepE2eeRead(read, serverCopy());
	expect(kept.text).toBe('hello');
	expect(kept.reactions).toEqual({ a: ['u1'] });
	expect(isE2eeObserved(kept)).toBe(true);
	// and it survives the next reload too
	expect(keepE2eeRead({ ...kept }, serverCopy()).text).toBe('hello');
});

test('a different envelope (an edit) or an unread message is left to be decrypted', () => {
	const read = rememberE2eeRead({ id: 'm1', text: 'hello' }, envelope, { text: 'hello' });
	const edited = { id: 'm1', text: `${envelope}-edited` };
	expect(keepE2eeRead(read, edited)).toBe(edited);
	const incoming = serverCopy();
	expect(keepE2eeRead({ id: 'm1', text: 'hello' }, incoming)).toBe(incoming);
	expect(keepE2eeRead(undefined, incoming)).toBe(incoming);
});

test('the wire cannot claim a message was read', () => {
	const forged = JSON.parse(JSON.stringify({ id: 'm1', text: 'planted', 'wabi.e2eeRead': { envelope, fields: { text: 'planted' } } }));
	expect(keepE2eeRead(forged, serverCopy()).text).toBe(envelope);
	// only an envelope can be remembered against
	expect(keepE2eeRead(rememberE2eeRead({ id: 'm1' }, 'plain text', { text: 'x' }), { id: 'm1', text: 'plain text' }).text).toBe('plain text');
});

test('an envelope is never what a row displays', () => {
	expect(displayTextForMessage(envelope)).toBe(E2EE_READING_TEXT);
	expect(displayTextForMessage('hello')).toBe('hello');
	expect(displayTextForMessage(undefined)).toBe('');
});
