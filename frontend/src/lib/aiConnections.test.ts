import { describe, expect, test } from 'bun:test';
import { connectionLabel, createAiConnection, reachableFromTheWeb, setupLine, type AiSetupDeps } from './aiConnections';

const text = { password: 'WRONG_PASSWORD', signIn: 'SIGN_IN_AGAIN', setup: 'SETUP_FAILED' };
const input = { origin: 'https://wabi.example', channelId: 'ch_1', app: 'codex' as const, password: 'hunter2' };

function rig(options: { refreshed?: boolean; stepup?: number; create?: number } = {}) {
	let session = 'expired';
	const sent: { url: string; init: RequestInit }[] = [];
	const deps: AiSetupDeps = {
		refresh: async () => { if (options.refreshed === false) return false; session = 'fresh'; return true; },
		token: () => session,
		stepup: async () => { if (options.stepup) throw Object.assign(new Error('refused'), { status: options.stepup }); return 'proof'; },
		fetch: (async (url: string, init: RequestInit) => {
			sent.push({ url, init });
			const status = options.create ?? 200;
			return new Response(JSON.stringify(status === 200 ? { id: 'a1', app: 'codex', url: 'https://wabi.example/mcp/a1' } : { error: 'Nope' }), { status });
		}) as AiSetupDeps['fetch']
	};
	return { deps, sent };
}

describe('connecting an AI', () => {
	test('one password, one request, and the server decides the rest', async () => {
		const { deps, sent } = rig();
		expect((await createAiConnection(input, deps, text)).url).toBe('https://wabi.example/mcp/a1');
		expect(sent).toHaveLength(1);
		expect(JSON.parse(String(sent[0].init.body))).toEqual({ channelId: 'ch_1', app: 'codex', origin: 'https://wabi.example' });
		expect(sent[0].init.headers).toMatchObject({ Authorization: 'Bearer fresh', 'X-Stepup-Token': 'proof' });
		expect(JSON.stringify(sent)).not.toContain('hunter2');
	});
	test('a refused password and an ended sign-in read differently', async () => {
		await expect(createAiConnection(input, rig({ stepup: 401 }).deps, text)).rejects.toThrow('WRONG_PASSWORD');
		await expect(createAiConnection(input, rig({ stepup: 401, refreshed: false }).deps, text)).rejects.toThrow('SIGN_IN_AGAIN');
		await expect(createAiConnection(input, rig({ create: 401 }).deps, text)).rejects.toThrow('SIGN_IN_AGAIN');
		await expect(createAiConnection(input, rig({ create: 403 }).deps, text)).rejects.toThrow('Nope');
	});
	test('the line to run names the Project and never holds shell characters from it', () => {
		expect(setupLine('codex', 'Garden club', 'https://w.example/mcp/a1')).toBe('codex mcp add wabi-garden-club --url https://w.example/mcp/a1');
		expect(connectionLabel('a; rm -rf ~ `x` $(y)', '')).toBe('wabi-a-rm-rf-x-y');
		expect(connectionLabel('สวน', 'https://w.example/mcp/00aa11bb22')).toBe('wabi-11bb22');
		expect(setupLine('claude', 'Garden club', 'https://w.example/mcp/a1')).toBe('https://w.example/mcp/a1');
	});
	test('a private address is not offered to web apps', () => {
		expect(reachableFromTheWeb('https://wabi.example/mcp/a')).toBe(true);
		for (const url of ['http://192.168.1.2:3001/mcp/a', 'http://localhost:3001/mcp/a', 'https://10.0.0.2/mcp/a']) expect(reachableFromTheWeb(url)).toBe(false);
	});
});
