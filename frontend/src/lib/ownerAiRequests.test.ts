import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { decideOwnerAi, groupRequests, loadOwnerAiRequests, ownerAiRow, readOwnerAiRequests, type OwnerAiAction } from './ownerAiRequests';

const line = (more: object = {}) => ({ requestId: 'a', username: 'robin', note: '', status: 'open', memberUserId: 3, memberName: 'ana', memberInGoodStanding: true, keptByMember: 2, botUserId: null, pausedByKeeper: false, pausedByOwner: false, createdAt: 1, ...more });
const rows = (...lines: object[]) => readOwnerAiRequests({ requests: lines })!.map((request) => ownerAiRow(request, 1));
const answering = (status: number, body: unknown) => (async () => Response.json(body, { status })) as unknown as typeof fetch;
const load = (status: number, body: unknown) => loadOwnerAiRequests({ server: '', token: '', fetch: answering(status, body) });

describe('the list of requests', () => {
	test('a name shows its hidden characters, and a note keeps its lines', () => {
		const [row] = rows(line({ username: 'ro\u200Bbin', note: 'one\ntw\u202Eo', memberName: 'an\u00ADa' }));
		expect([row.shownName, row.shownNote, row.shownMember]).toEqual(['ro[U+200B]bin', 'one\ntw[U+202E]o', 'an[U+00AD]a']);
		expect(row.marks.hidden).toBe(true);
	});
	test('a list that is not understood is a problem, not an empty list', async () => {
		for (const odd of [null, {}, { requests: 'x' }, { requests: [{}] }, { requests: [line({ status: 'new' })] }, { requests: [line({ status: 'approved' })] }]) {
			expect(readOwnerAiRequests(odd)).toBeNull();
			expect(await load(200, odd)).toEqual({ view: 'error' });
		}
		expect(await load(200, { requests: [] })).toEqual({ view: 'ready', requests: [] });
	});
	test('a damaged file, an older server and a server that is down are told apart', async () => {
		expect(await load(503, { error: 'cannot read', type: 'ServiceUnavailable' })).toEqual({ view: 'unreadable' });
		expect(await load(503, '<html>')).toEqual({ view: 'error' });
		expect(await load(404, { error: 'not_found' })).toEqual({ view: 'old' });
		expect(await load(403, { error: 'no', type: 'Forbidden' })).toEqual({ view: 'error' });
	});
	test('the two pauses are kept apart, and an AI of the owner has the keeper’s', () => {
		const ai = { status: 'approved', botUserId: 7 };
		const seen = rows(line({ ...ai, pausedByKeeper: true }), line({ ...ai, requestId: 'b', pausedByOwner: true }), line({ ...ai, requestId: 'c', memberUserId: 1, pausedByKeeper: true }));
		expect(seen.map((row) => [row.paused, row.pausedByOther])).toEqual([[false, true], [true, false], [true, false]]);
		expect(groupRequests(seen).kept).toHaveLength(3);
	});
});

describe('an answer of the owner', () => {
	const decide = async (action: OwnerAiAction, password: string | null, status: number, body: unknown, stepup: () => Promise<string> = async () => 'proof') => {
		const sent: { url: string; headers: Record<string, string>; body: unknown }[] = [];
		const fetch = (async (url: string, init: RequestInit) => { sent.push({ url, headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) }); return Response.json(body, { status }); }) as unknown as typeof globalThis.fetch;
		return { answer: await decideOwnerAi({ server: '', token: 'key' }, action, password, { stepup, fetch }), sent };
	};
	const approve: OwnerAiAction = { kind: 'approve', requestId: 'a' };
	test('approving and resuming send the proof of the password; taking away sends none', async () => {
		const yes = await decide(approve, 'secret', 200, { botUserId: 7 });
		expect(yes.answer).toEqual({ outcome: 'done', note: null, botUserId: 7 });
		expect(yes.sent).toEqual([{ url: '/api/bot/member-ai/approve', headers: { Authorization: 'Bearer key', 'Content-Type': 'application/json', 'X-Stepup-Token': 'proof' }, body: { requestId: 'a' } }]);
		expect((await decide({ kind: 'resume', botUserId: 7 }, 'secret', 200, {})).sent[0]).toMatchObject({ url: '/api/bot/member-ai/pause', headers: { 'X-Stepup-Token': 'proof' }, body: { botUserId: 7, paused: false } });
		// A reason goes along only when there is one: an older server refuses what it does not know.
		for (const [reason, body] of [[undefined, { requestId: 'a' }], ['  ', { requestId: 'a' }], [' Not now. ', { requestId: 'a', reason: 'Not now.' }]] as const) expect((await decide({ kind: 'deny', requestId: 'a', reason }, null, 200, {})).sent[0].body).toEqual(body);
		for (const kind of ['pause', 'retire'] as const) expect((await decide({ kind, botUserId: 7 }, null, 200, { retired: true })).sent[0].headers['X-Stepup-Token']).toBeUndefined();
	});
	test('nothing is sent without the right password, and it is asked for again', async () => {
		expect(await decide(approve, null, 200, {})).toEqual({ answer: { outcome: 'password', key: 'member_ai.password_needed' }, sent: [] });
		const wrong = await decide(approve, 'x', 200, {}, async () => { throw Object.assign(new Error('invalid password'), { stage: 'stepup', status: 401 }); });
		const ended = await decide(approve, 'x', 200, {}, async () => { throw Object.assign(new Error('Credential is no longer valid'), { stage: 'stepup', status: 401 }); });
		expect(ended).toEqual({ answer: { outcome: 'failed', key: 'member_ai.signed_out' }, sent: [] });
		expect(wrong).toEqual({ answer: { outcome: 'password', key: 'member_ai.password_wrong' }, sent: [] });
		const wait = await decide(approve, 'x', 200, {}, async () => { throw Object.assign(new Error('Wait 30 seconds'), { stage: 'stepup', status: 429, passwordWait: true }); });
		expect(wait.answer).toMatchObject({ outcome: 'password', reason: 'Wait 30 seconds' });
		expect((await decide(approve, 'x', 200, {}, async () => { throw new TypeError('offline'); })).answer.outcome).toBe('failed');
		// The proof was too old when it arrived.
		expect((await decide(approve, 'x', 401, { error: 'again' })).answer).toEqual({ outcome: 'password', key: 'member_ai.password_again' });
	});
	test('a refusal has the server’s reason, and what is not known is not called done or refused', async () => {
		expect((await decide(approve, 'x', 409, { error: 'This request was already answered', type: 'Conflict' })).answer).toEqual({ outcome: 'refused', key: 'member_ai.refused', reason: 'This request was already answered' });
		expect((await decide(approve, 'x', 500, { error: 'Internal server error', type: 'Internal' })).answer).toEqual({ outcome: 'failed', key: 'member_ai.unsure' });
		expect((await decide(approve, 'x', 503, '<html>')).answer.outcome).toBe('failed');
		expect((await decide({ kind: 'retire', botUserId: 7 }, null, 200, { retired: false, switchedOff: true })).answer).toMatchObject({ outcome: 'done', note: 'unsaved' });
		expect((await decide({ kind: 'pause', botUserId: 7 }, null, 200, { saved: false })).answer).toMatchObject({ outcome: 'done', note: 'unsaved' });
	});
});

const read = (path: string) => readFileSync(join(import.meta.dir, path), 'utf8');
test('the panel is mounted once, on the AI page, and shows itself to the owner alone', () => {
	const admin = read('components/AdminWorkspace.svelte');
	expect(admin.match(/<MemberAiRequestsPanel/g)).toHaveLength(1);
	const ai = admin.slice(admin.indexOf("{:else if section === 'ai'}"), admin.indexOf("{:else if section === 'gates'}"));
	expect(ai).toContain('<MemberAiRequestsPanel />');
	const panel = read('components/admin/MemberAiRequestsPanel.svelte');
	expect(panel).toMatch(/\{#if isOwner\}\s*<section/);
	expect(panel).not.toMatch(/window\.(confirm|alert|prompt)/);
	expect(panel).not.toMatch(/#[0-9a-f]{3,6}\b|rgb\(/i);
});
