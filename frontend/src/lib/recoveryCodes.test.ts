import { expect, test } from 'bun:test';
import { countRecoveryCodes, inGroups, makeRecoveryCodes, useRecoveryCode } from './recoveryCodes';

const answer = (status: number, body: unknown) => (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
const place = (status: number, body: unknown) => ({ server: 'https://chat.example', token: 't', fetch: answer(status, body) });
const lost = (async () => { throw new TypeError('network'); }) as unknown as typeof fetch;

test('an answer that is not understood is never shown as "no codes"', async () => {
	expect(await countRecoveryCodes(place(200, { unused: 0 }))).toEqual({ view: 'ready', unused: 0, former: 0 });
	expect(await countRecoveryCodes(place(200, { unused: 5, heldByFormerOwners: 2 }))).toEqual({ view: 'ready', unused: 5, former: 2 });
	expect((await countRecoveryCodes(place(200, {}))).view).toBe('error');
	expect((await countRecoveryCodes(place(405, null))).view).toBe('old');
	expect((await countRecoveryCodes({ ...place(200, {}), fetch: lost })).view).toBe('error');
});

test('making codes: the password first, and a lost answer is said to be unsure', async () => {
	const proof = async () => 'proof';
	expect(await makeRecoveryCodes(place(200, { codes: ['a', 'b'] }), 'p', proof)).toEqual({ outcome: 'done', codes: ['a', 'b'] });
	expect(await makeRecoveryCodes(place(200, { codes: [] }), 'p', proof)).toEqual({ outcome: 'failed', text: 'recovery_codes.unsure' });
	expect(await makeRecoveryCodes(place(500, { error: 'Failed' }), 'p', proof)).toEqual({ outcome: 'failed', text: 'recovery_codes.unsure' });
	expect(await makeRecoveryCodes(place(403, { error: 'Only the owner' }), 'p', proof)).toEqual({ outcome: 'failed', text: 'recovery_codes.refused', reason: 'Only the owner' });
	const wrong = async () => { throw Object.assign(new Error('Invalid password'), { status: 401 }); };
	expect(await makeRecoveryCodes(place(200, {}), 'p', wrong)).toEqual({ outcome: 'password', text: 'recovery_codes.password_wrong' });
	const wait = async () => { throw Object.assign(new Error('Wait 30 seconds'), { status: 429, passwordWait: true }); };
	expect(await makeRecoveryCodes(place(200, {}), 'p', wait)).toEqual({ outcome: 'password', text: 'recovery_codes.refused', reason: 'Wait 30 seconds' });
});

test('using a code: a server that only gave ownership back is not taken for a new password', async () => {
	const use = (status: number, body: unknown) => useRecoveryCode('https://chat.example', 'c', 'chosen-anew', answer(status, body));
	expect(await use(200, { success: true, username: 'keeper', passwordChanged: true })).toEqual({ outcome: 'done', username: 'keeper' });
	expect((await use(200, { success: true, owner_user_id: 1 })).outcome).toBe('unsure');
	expect((await use(401, { error: 'invalid' })).outcome).toBe('wrong');
	expect((await use(400, { error: 'Password' })).outcome).toBe('password');
	expect((await use(422, null)).outcome).toBe('old');
	expect((await use(500, null)).outcome).toBe('unsure');
	expect((await useRecoveryCode('https://chat.example', 'c', 'chosen-anew', lost)).outcome).toBe('unsure');
});

test('a code is shown in groups of four', () => {
	expect(inGroups('0123456789abcdef')).toBe('0123-4567-89ab-cdef');
});
