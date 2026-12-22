import { expect, test } from 'bun:test';
import { tailcatCardState } from './tailcatCardState';

const on = { enabled: true, registered: false };

test('an open tunnel comes first, so a guest who is still connected can disconnect', () => {
	expect(tailcatCardState({ info: null, desktop: true, connected: true, refusedStatus: 403 })).toBe('connected');
});
test('403 says members only; every other failure is an error', () => {
	expect(tailcatCardState({ info: null, desktop: true, connected: false, refusedStatus: 403 })).toBe('members_only');
	// Also when an earlier answer is still there.
	expect(tailcatCardState({ info: on, desktop: true, connected: false, refusedStatus: 403 })).toBe('members_only');
	for (const refusedStatus of [500, 401, 0]) {
		expect(tailcatCardState({ info: on, desktop: true, connected: false, refusedStatus })).toBe('error');
	}
});
test('the other states are unchanged', () => {
	expect(tailcatCardState({ info: null, desktop: true, connected: false })).toBe('checking');
	expect(tailcatCardState({ info: { enabled: false, registered: true }, desktop: true, connected: false })).toBe('not_offered');
	expect(tailcatCardState({ info: on, desktop: false, connected: true })).toBe('needs_app');
	expect(tailcatCardState({ info: on, desktop: true, connected: false })).toBe('not_registered');
	expect(tailcatCardState({ info: { enabled: true, registered: true }, desktop: true, connected: false })).toBe('registered');
});
