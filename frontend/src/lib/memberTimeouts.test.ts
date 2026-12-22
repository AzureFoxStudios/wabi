import { describe, expect, test } from 'bun:test';
import { canSeeMemberTimeouts, createMemberTimeoutsLoader, liftOutcome, readMemberTimeouts, summarizeTimeouts } from './memberTimeouts';

const NOW = Date.parse('2026-12-22T12:00:00Z');
const later = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString();

describe('who sees the card', () => {
	const see = (viewerRole: string, targetRole: string, more: Partial<Parameters<typeof canSeeMemberTimeouts>[0]> = {}) =>
		canSeeMemberTimeouts({ viewerRole, viewerAccountId: 1, targetAccountId: 2, targetRole, targetRoles: [], adminsOnAdmins: false, ...more });
	test('staff above the member', () => {
		expect(see('mod', 'member')).toBe(true);
		expect(see('owner', 'admin')).toBe(true);
		for (const [viewer, target] of [['mod', 'mod'], ['mod', 'admin'], ['admin', 'owner'], ['member', 'member'], ['member', 'guest']]) expect(see(viewer, target)).toBe(false);
		expect(see('admin', 'member', { targetAccountId: 1 })).toBe(false);
		expect(see('admin', 'member', { targetAccountId: null })).toBe(false);
		expect(see('mod', 'member', { targetRoles: ['admin'] })).toBe(false);
	});
	test('an admin sees another admin only with the switch on', () => {
		expect(see('admin', 'admin')).toBe(false);
		expect(see('admin', 'admin', { adminsOnAdmins: true })).toBe(true);
		expect(see('admin', 'owner', { adminsOnAdmins: true })).toBe(false);
	});
});

test('an answer it does not understand is an error, never "no timeout"', () => {
	for (const bad of [null, {}, { timeouts: [] }, { timeouts: {}, canLift: true }, { timeouts: [{ until: later(5), source: 'other' }], canLift: true }]) {
		expect(readMemberTimeouts(bad, NOW)).toEqual({ state: 'error' });
	}
	expect(readMemberTimeouts({ canLift: false, timeouts: [
		{ until: later(-1), source: 'report', reason: 'over' },
		{ until: later(5), source: 'no_report', reason: 'a rule name' },
		{ until: null, source: 'report', reason: 'spam' }
	] }, NOW)).toEqual({ state: 'ready', canLift: false, entries: [
		{ until: later(5), source: 'no_report', reason: null },
		{ until: null, source: 'report', reason: 'spam' }
	] });
});

test('the summary counts, takes the last end and caps the reasons', () => {
	expect(summarizeTimeouts([], NOW)).toBeNull();
	expect(summarizeTimeouts([{ until: later(-5), source: 'report', reason: 'x' }], NOW)).toBeNull();
	const long = (letter: string) => letter.repeat(200);
	const summary = summarizeTimeouts(['a', 'b', 'c'].map((letter, index) => ({ until: later(index + 1), source: 'report' as const, reason: long(letter) })), NOW)!;
	expect(summary).toMatchObject({ count: 3, lastUntil: NOW + 3 * 60_000, hasReport: true, hasNoReport: false, moreReasons: 1 });
	expect(summary.reasons.map((reason) => reason.short.length)).toEqual([121, 121]);
	expect(summary.reasons[0].full).toBe(long('a'));
	expect(summarizeTimeouts([{ until: null, source: 'no_report', reason: null }], NOW)).toMatchObject({ count: 1, lastUntil: null, hasNoReport: true });
});

test('every lift answer becomes one plain outcome', () => {
	expect(liftOutcome(200, { liftedCount: 2 })).toEqual({ kind: 'done', count: 2 });
	expect(liftOutcome(200, { liftedCount: 0 })).toEqual({ kind: 'none' });
	expect(liftOutcome(403, { error: 'raw words' })).toEqual({ kind: 'refused' });
	expect(liftOutcome(404, null)).toEqual({ kind: 'gone' });
	for (const [status, body] of [[503, {}], [200, {}], [200, { liftedCount: '2' }], [null, null]] as const) expect(liftOutcome(status, body)).toEqual({ kind: 'unconfirmed' });
});

describe('the loader', () => {
	const at = (targetId: number) => ({ server: 'https://one.example', accountId: 1, targetId });
	test('a refusal hides the card, no answer is an error', async () => {
		expect(await createMemberTimeoutsLoader(async () => ({ status: 403, body: {} })).load(at(2))).toEqual({ state: 'hidden' });
		expect(await createMemberTimeoutsLoader(async () => { throw new Error('offline'); }).load(at(2))).toEqual({ state: 'error' });
	});
	test('an answer for the previous member is dropped', async () => {
		const release: Array<() => void> = [];
		const loader = createMemberTimeoutsLoader(() => new Promise((resolve) => release.push(() => resolve({ status: 200, body: { timeouts: [], canLift: true } }))));
		const first = loader.load(at(2));
		const second = loader.load(at(3));
		release.forEach((go) => go());
		expect(await first).toBeNull();
		expect(await second).toEqual({ state: 'ready', entries: [], canLift: true });
		const lift = loader.lift(at(3));
		loader.forget();
		release.at(-1)!();
		expect(await lift).toBeNull();
	});
	test('a lift that got no answer is unconfirmed', async () => {
		const loader = createMemberTimeoutsLoader(async (_scope, path, method) => {
			if (method === 'POST') { expect(path).toBe('/api/server-center/members/2/timeouts/lift'); throw new Error('cut off'); }
			return { status: 200, body: { timeouts: [], canLift: true } };
		});
		await loader.load(at(2));
		expect(await loader.lift(at(2))).toEqual({ kind: 'unconfirmed' });
	});
});
