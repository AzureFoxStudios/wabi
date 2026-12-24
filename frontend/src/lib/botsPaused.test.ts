import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import en from './i18n/locales/en.json';
import es from './i18n/locales/es.json';
import th from './i18n/locales/th.json';
import { loadBotsPaused, loadWaiting, needsPassword, readBotsPaused, readWaiting, resumeFailure, resumeSummary, saveBotsPaused, type Waiting } from './botsPaused';

const none: Waiting = { queued: 0, projects: 0, blockedQueued: 0, blockedProjects: 0, running: 0, cannotStart: 0 };
const request = { server: 'https://one.example', token: 'fake' };
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });
function answer(status: number, body: unknown): { calls: { url: string; init: RequestInit }[] } {
	const calls: { url: string; init: RequestInit }[] = [];
	globalThis.fetch = (async (url: string, init: RequestInit) => {
		calls.push({ url, init });
		return new Response(JSON.stringify(body), { status });
	}) as unknown as typeof fetch;
	return { calls };
}

describe('reading the switch', () => {
	test('only a real false means bots run', () => {
		expect(readBotsPaused({ paused: false }).paused).toBe(false);
		for (const odd of [{ paused: true }, {}, { paused: 'no' }, null, undefined, 5]) expect(readBotsPaused(odd).paused).toBe(true);
	});

	test('the password is asked for a resume and for nothing else', () => {
		expect(needsPassword(true, false)).toBe(true);
		expect([needsPassword(false, true), needsPassword(true, true), needsPassword(false, false)]).toEqual([false, false, false]);
	});

	test('a settings file that cannot be read is its own state; another failure is an error', async () => {
		answer(503, { error: 'x', success: false });
		expect(await loadBotsPaused(request)).toBeNull();
		answer(503, '<html>the server is down</html>');
		await expect(loadBotsPaused(request)).rejects.toMatchObject({ status: 503 });
		answer(500, { error: 'x' });
		await expect(loadBotsPaused(request)).rejects.toMatchObject({ status: 500 });
		answer(200, { config: { paused: true, changedBy: 1, changedAt: '2026-12-22T10:00:00Z' } });
		expect(await loadBotsPaused(request)).toEqual({ paused: true, changedBy: 1, changedAt: '2026-12-22T10:00:00Z' });
	});
});

describe('saving', () => {
	test('a pause sends no password proof and says when something is still finishing', async () => {
		const { calls } = answer(200, { config: { paused: true }, inFlightSettled: false });
		expect(await saveBotsPaused(request, true)).toEqual({ settled: false });
		expect(calls[0].init.body).toBe('{"paused":true}');
		expect(calls[0].init.headers).not.toHaveProperty('X-Stepup-Token');
	});

	test('a resume carries the proof', async () => {
		const { calls } = answer(200, { config: { paused: false } });
		expect(await saveBotsPaused(request, false, 'proof')).toEqual({ settled: true });
		expect(calls[0].init.headers).toMatchObject({ 'X-Stepup-Token': 'proof' });
	});
});

describe('a resume that failed', () => {
	const refused = (status: number, extra: object = {}) => Object.assign(new Error('server words'), { status, ...extra });
	test('a wrong password and the wait after too many keep the form open, and the wait says how long', () => {
		expect(resumeFailure(refused(401, { stage: 'stepup' }), false)).toEqual({ key: 'bots_paused.wrong_password', again: true });
		const wait = Object.assign(new Error('Wait 30 seconds, then try again.'), { status: 429, stage: 'stepup', passwordWait: true });
		expect(resumeFailure(wait, false)).toEqual({ key: 'bots_paused.refused', text: 'Wait 30 seconds, then try again.', again: true });
	});
	test('any other refusal changed nothing; silence after sending may have', () => {
		expect(resumeFailure(refused(403), true)).toEqual({ key: 'bots_paused.refused', again: false });
		expect(resumeFailure(refused(429, { stage: 'stepup' }), false)).toEqual({ key: 'bots_paused.refused', again: false });
		expect(resumeFailure(new TypeError('Failed to fetch'), true)).toEqual({ key: 'bots_paused.unsure', again: false });
		expect(resumeFailure(new TypeError('Failed to fetch'), false)).toEqual({ key: 'bots_paused.refused', again: false });
	});
});

describe('what waits', () => {
	test('six whole numbers or nothing', async () => {
		expect(readWaiting({ ...none, queued: 3, oldestQueuedAtMicros: null })).toEqual({ ...none, queued: 3 });
		for (const odd of [{ ...none, queued: -1 }, { ...none, queued: '3' }, { queued: 1 }, null]) expect(readWaiting(odd)).toBeNull();
		answer(503, {});
		expect(await loadWaiting(request)).toBeNull();
	});

	test('the resume says what can start, what is held back and what cannot start', () => {
		const keys = (waiting: Waiting | null) => resumeSummary(waiting).map((line) => line.key.replace('bots_paused.', ''));
		expect(keys(null)).toEqual(['waiting_unknown']);
		expect(keys(none)).toEqual(['resume_nothing_waiting']);
		expect(resumeSummary({ ...none, queued: 3, projects: 2, blockedQueued: 1, blockedProjects: 1, running: 1 })).toEqual([
			{ key: 'bots_paused.resume_waiting', values: { queued: 3, projects: 2 } },
			{ key: 'bots_paused.resume_blocked', values: { blockedQueued: 1, blockedProjects: 1 } }
		]);
		expect(keys({ ...none, running: 2 })).toEqual(['resume_nothing_waiting', 'resume_running']);
		expect(keys({ ...none, queued: 1, projects: 1, cannotStart: 2 })).toEqual(['resume_waiting', 'resume_cannot_start']);
	});
});

describe('the switch is where the owner looks, and its words are true', () => {
	const read = (path: string) => readFileSync(join(import.meta.dir, path), 'utf8');

	test('it is mounted once, above the rooms a bot may use', () => {
		const admin = read('components/AdminWorkspace.svelte');
		expect(admin.split('<BotsPausedRow').length).toBe(2);
		const ai = admin.slice(admin.indexOf("{:else if section === 'ai'}"), admin.indexOf("{:else if section === 'gates'}"));
		expect(ai).toMatch(/<ServerAiPanel \/>[\s\S]*<BotsPausedRow \/>[\s\S]*<BotRoomsPanel \/>/);
	});

	test('only the resume asks for the password, and only the owner counts', () => {
		const row = read('components/admin/BotsPausedRow.svelte');
		expect(row.match(/requestStepupToken\(/g)?.length).toBe(1);
		expect(row).toMatch(/pausing \? undefined : await requestStepupToken\(/);
		expect(row).toMatch(/if \(!isOwner\) return;[\s\S]*loadWaiting\(/);
		expect(row).toContain('autocomplete="current-password"');
	});

	test('the English says what a pause does not do and promises nothing', () => {
		const text = en.bots_paused as Record<string, string>;
		const all = Object.values(text).join(' ');
		for (const part of ['Nothing is deleted', 'they wait', 'does not stop', 'resumes, cancels or takes it over']) expect(all).toContain(part);
		expect(text.resume_waiting).toContain('can start');
		expect(text.resume_waiting).not.toContain('will start');
		expect(text.resume_waiting).toContain('paid with the provider key set up in that worker program');
		expect(all).not.toMatch(/everywhere|own AI account|permanent/);
	});

	test('all three languages have every text with the same values', () => {
		const names = (text: string) => [...text.matchAll(/\{(\w+)/g)].map((match) => match[1]).filter((name) => name !== 'other' && name !== 'one').sort().filter((name, at, list) => name !== list[at - 1]);
		const base = en.bots_paused as Record<string, string>;
		for (const locale of [es, th] as unknown as { bots_paused: Record<string, string> }[]) {
			expect(Object.keys(locale.bots_paused)).toEqual(Object.keys(base));
			for (const key of Object.keys(base)) expect([key, names(locale.bots_paused[key])]).toEqual([key, names(base[key])]);
		}
	});
});
