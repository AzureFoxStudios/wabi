import { describe, expect, mock, test } from 'bun:test';
import { writable } from 'svelte/store';

// Making an administrator asks for the owner's password again (question 11):
// the admin grant carries a step-up token; other roles never do.

class SocketFixture {
	connected = true;
	listeners = new Map<string, Set<(payload: any) => void>>();
	sent: { event: string; payload: any }[] = [];
	on(event: string, fn: (payload: any) => void) { const set = this.listeners.get(event) ?? new Set(); set.add(fn); this.listeners.set(event, set); }
	off(event: string, fn: (payload: any) => void) { this.listeners.get(event)?.delete(fn); }
	emit(event: string, payload?: unknown) { this.sent.push({ event, payload }); }
	receive(event: string, payload?: unknown) { for (const fn of this.listeners.get(event) ?? []) fn(payload); }
}

const presenceSocket = new SocketFixture();
mock.module('./socketConnection', () => ({ getSocket: () => presenceSocket }));
mock.module('./socketConnectionState', () => ({ socket: writable<any>(presenceSocket) }));
mock.module('./groupAccess', () => ({ groupMembership: { realm: () => 'realm-1' } }));
mock.module('$app/environment', () => ({ browser: false, dev: false, building: false }));
// userListHelpers' other helpers pull in the app shell.
mock.module('$lib/peopleTracker', () => ({
	isTrackedPersonStatusAlertsEnabled: () => false, rememberPeople: () => {}, toggleTrackedPersonStatusAlerts: () => {}
}));
mock.module('$lib/payments/paymentLaunch', () => ({ queueConversationPaymentLaunch: () => {} }));
mock.module('$lib/localNicknames', () => ({ getUserIdentityKey: () => '' }));
mock.module('$lib/calling', () => ({ startCall: () => {} }));

const { requestServerRoleChange, adminRoleStepup } = await import('./serverRoleCommands');
const { requestLiveRoleChange } = await import('./components/userListHelpers');
const { assignRole } = await import('./presenceStore');
const { projectBotHeaders } = await import('./projectAIConnectionHeaders');

const options = { isCurrent: () => true, onInvalidated: () => () => {}, requestId: 'command-1' };

describe('server role command step-up', () => {
	test('the assign-role payload carries stepupToken when given and omits it otherwise', async () => {
		const socket = new SocketFixture();
		const admin = requestServerRoleChange(socket, 2, 'admin', { ...options, stepupToken: 'proof-1' });
		expect(socket.sent[0]).toEqual({ event: 'assign-role', payload: { targetUserId: 2, roleName: 'admin', requestId: 'command-1', stepupToken: 'proof-1' } });
		socket.receive('assign-role-success', { targetUserId: 2, role: 'Admin', requestId: 'command-1' });
		await admin;
		const mod = requestServerRoleChange(socket, 3, 'mod', { ...options, requestId: 'command-2' });
		expect(socket.sent[1].payload).toEqual({ targetUserId: 3, roleName: 'mod', requestId: 'command-2' });
		expect('stepupToken' in socket.sent[1].payload).toBe(false);
		socket.receive('assign-role-success', { targetUserId: 3, role: 'Moderator', requestId: 'command-2' });
		await mod;
	});

	test('assign-role-error with stepupRequired rejects with the server text', async () => {
		const socket = new SocketFixture();
		const pending = requestServerRoleChange(socket, 2, 'admin', options);
		socket.receive('assign-role-error', { requestId: 'command-1', targetUserId: 2, error: 'Re-enter your password to make an administrator', stepupRequired: true });
		const error = await pending.catch((e) => e);
		expect(error).toBeInstanceOf(Error);
		expect(error.message).toBe('Re-enter your password to make an administrator');
		expect(error.stepupRequired).toBe(true);
	});

	test('the live role change used by the member list and popout sends the step-up only when given', async () => {
		const socket = new SocketFixture();
		const admin = requestLiveRoleChange(socket, 5, 'admin', { stepupToken: 'proof-2' });
		expect(socket.sent[0].payload.stepupToken).toBe('proof-2');
		socket.receive('assign-role-error', { requestId: socket.sent[0].payload.requestId, error: 'Re-enter your password to make an administrator', stepupRequired: true });
		const error = await admin.catch((e) => e);
		expect(error.message).toBe('Re-enter your password to make an administrator');
		expect(error.stepupRequired).toBe(true);
		const mod = requestLiveRoleChange(socket, 5, 'mod');
		expect('stepupToken' in socket.sent[1].payload).toBe(false);
		socket.receive('assign-role-success', { requestId: socket.sent[1].payload.requestId, targetUserId: 5 });
		await mod;
	});

	test('presenceStore.assignRole passes the step-up token through', async () => {
		const pending = assignRole(7, 'admin', 'proof-3');
		const sent = presenceSocket.sent.at(-1)!;
		expect(sent.event).toBe('assign-role');
		expect(sent.payload.stepupToken).toBe('proof-3');
		presenceSocket.receive('assign-role-success', { targetUserId: 7, role: 'Admin', requestId: sent.payload.requestId });
		await pending;
		const mod = assignRole(7, 'mod');
		const modSent = presenceSocket.sent.at(-1)!;
		expect('stepupToken' in modSent.payload).toBe(false);
		presenceSocket.receive('assign-role-success', { targetUserId: 7, role: 'Moderator', requestId: modSent.payload.requestId });
		await mod;
	});
});

describe('asking for the password before making an administrator', () => {
	test('admin asks for the password and mints a step-up from it', async () => {
		const asked: string[] = [];
		const result = await adminRoleStepup('admin', {
			ask: async () => { asked.push('ask'); return 'secret'; },
			mint: async (password) => `token-for-${password}`,
			wrongPassword: 'That password is not correct'
		});
		expect(asked).toEqual(['ask']);
		expect(result).toEqual({ stepupToken: 'token-for-secret' });
	});

	test('a moderator grant asks for nothing and sends no step-up', async () => {
		let asked = false;
		const result = await adminRoleStepup('mod', {
			ask: async () => { asked = true; return 'secret'; },
			mint: async () => 'unused',
			wrongPassword: 'That password is not correct'
		});
		expect(asked).toBe(false);
		expect(result).toEqual({});
	});

	test('cancelling the prompt sends nothing', async () => {
		let minted = false;
		const result = await adminRoleStepup('admin', { ask: async () => null, mint: async () => { minted = true; return 'x'; }, wrongPassword: 'wrong' });
		expect(result).toBeNull();
		expect(minted).toBe(false);
	});

	test('a wrong password is a refusal with its own text', async () => {
		const refused = Object.assign(new Error('Invalid password'), { status: 401, stage: 'stepup' });
		const error = await adminRoleStepup('admin', { ask: async () => 'bad', mint: async () => { throw refused; }, wrongPassword: 'That password is not correct' }).catch((e) => e);
		expect(error.message).toBe('That password is not correct');
		const offline = new Error('Failed to fetch');
		expect(await adminRoleStepup('admin', { ask: async () => 'pw', mint: async () => { throw offline; }, wrongPassword: 'x' }).catch((e) => e)).toBe(offline);
	});
});

describe('Project AI connection headers', () => {
	test('create and project-access carry X-Stepup-Token, disable does not', () => {
		for (const path of ['create', 'project-access']) {
			expect(projectBotHeaders(path, 'account', 'proof')).toEqual({ 'Content-Type': 'application/json', Authorization: 'Bearer account', 'X-Stepup-Token': 'proof' });
		}
		expect(projectBotHeaders('disable', 'account', 'proof')).toEqual({ 'Content-Type': 'application/json', Authorization: 'Bearer account' });
		expect(projectBotHeaders('create', 'account')).toEqual({ 'Content-Type': 'application/json', Authorization: 'Bearer account' });
	});
});
