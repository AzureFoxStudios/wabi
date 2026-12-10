import { describe, expect, test } from 'bun:test';
import { createProjectAIConnection, type ProjectAISetupDeps } from './projectAIConnectionSetup';

// Connecting a Project AI asks for the owner's password (question 11). An expired sign-in
// token must be renewed before that step-up, and a refused sign-in token must never be
// reported to the owner as a wrong password.

const text = { password: 'WRONG_PASSWORD', signIn: 'SIGN_IN_AGAIN', owner: 'OWNER_ONLY', setup: 'SETUP_FAILED', changed: 'CHANGED' };
const origin = 'https://wabi.example';

function rig(options: { refreshed?: boolean; stepupStatus?: number; createStatus?: number; accessStatus?: number } = {}) {
	let session = 'expired-access';
	const calls: string[] = [];
	const stepupBearers: string[] = [];
	const bearers: Record<string, string | undefined> = {};
	const deps: ProjectAISetupDeps = {
		refresh: async () => {
			calls.push('refresh');
			if (options.refreshed === false) return false;
			session = 'fresh-access';
			return true;
		},
		token: () => session,
		stepup: async (_origin, bearer) => {
			calls.push('stepup');
			stepupBearers.push(bearer);
			if (options.stepupStatus) throw Object.assign(new Error('refused'), { status: options.stepupStatus, stage: 'stepup' });
			return 'proof-1';
		},
		fetch: (async (url: string, init: RequestInit) => {
			const path = String(url).split('/api/bot/')[1];
			calls.push(path);
			bearers[path] = (init.headers as Record<string, string>).Authorization;
			const status = path === 'create' ? options.createStatus ?? 200 : path === 'project-access' ? options.accessStatus ?? 200 : 200;
			const body = path === 'create' ? { botUserId: 7, botToken: 'bot-secret' } : { ok: true };
			return new Response(JSON.stringify(status === 200 ? body : { error: 'Account credentials changed; authenticate again' }), { status });
		}) as ProjectAISetupDeps['fetch']
	};
	// The component compares against the live sign-in token, exactly like this.
	const isCurrent = (token: string | null) => token === session;
	return { deps, calls, stepupBearers, bearers, input: { origin, project: 'proj-1', username: 'codex', password: 'hunter2', isCurrent } };
}

describe('Project AI connection setup', () => {
	test('an expired sign-in token is renewed before the step-up, and the renewed token is used throughout', async () => {
		const r = rig();
		const created = await createProjectAIConnection(r.input, r.deps, text);
		expect(r.calls).toEqual(['refresh', 'stepup', 'create', 'project-access']);
		expect(r.stepupBearers).toEqual(['fresh-access']);
		expect(r.bearers.create).toBe('Bearer fresh-access');
		expect(created).toEqual({ token: 'fresh-access', botUserId: 7, botToken: 'bot-secret' });
	});

	test('a 401 from create is a sign-in problem, not a wrong password', async () => {
		const r = rig({ createStatus: 401 });
		await expect(createProjectAIConnection(r.input, r.deps, text)).rejects.toThrow('SIGN_IN_AGAIN');
	});

	test('a 401 from project-access is a sign-in problem and the new bot is disabled again', async () => {
		const r = rig({ accessStatus: 401 });
		await expect(createProjectAIConnection(r.input, r.deps, text)).rejects.toThrow('SIGN_IN_AGAIN');
		expect(r.calls).toContain('disable');
	});

	test('a 401 from the step-up with a fresh sign-in token is a wrong password, and nothing is created', async () => {
		const r = rig({ stepupStatus: 401 });
		await expect(createProjectAIConnection(r.input, r.deps, text)).rejects.toThrow('WRONG_PASSWORD');
		expect(r.calls).toEqual(['refresh', 'stepup']);
	});

	test('a 401 from the step-up after a failed renewal asks to sign in again', async () => {
		const r = rig({ refreshed: false, stepupStatus: 401 });
		await expect(createProjectAIConnection(r.input, r.deps, text)).rejects.toThrow('SIGN_IN_AGAIN');
		expect(r.calls).not.toContain('create');
	});

	test('a 403 from create still says only the owner can connect an AI', async () => {
		const r = rig({ createStatus: 403 });
		await expect(createProjectAIConnection(r.input, r.deps, text)).rejects.toThrow('OWNER_ONLY');
	});
});
