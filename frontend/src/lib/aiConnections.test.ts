import { describe, expect, test } from 'bun:test';
import { connectionLabel, aiCanUse, connectedServerAis, createServerAiConnection, forSmallModel, madeElsewhere, moveAiConnection, reachableFromTheWeb, serverSetupLine, setupLine, type AiSetupDeps } from './aiConnections';
import en from './i18n/locales/en.json';
import es from './i18n/locales/es.json';
import th from './i18n/locales/th.json';

const text = { password: 'WRONG_PASSWORD', signIn: 'SIGN_IN_AGAIN', setup: 'SETUP_FAILED' };
const input = { origin: 'https://wabi.example', app: 'codex' as const, password: 'hunter2', rooms: [], isCurrent: () => true };

function rig(options: { refreshed?: boolean; stepup?: number; create?: number } = {}) {
	let session = 'expired';
	const sent: { url: string; init: RequestInit }[] = [];
	const deps: Parameters<typeof createServerAiConnection>[1] = {
		wait: async () => {}, now: () => 1_000_000,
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
		expect((await createServerAiConnection(input, deps, text)).connection.url).toBe('https://wabi.example/mcp/a1');
		expect(sent).toHaveLength(1);
		expect(JSON.parse(String(sent[0].init.body))).toEqual({ app: 'codex', origin: 'https://wabi.example' });
		expect(sent[0].init.headers).toMatchObject({ Authorization: 'Bearer fresh', 'X-Stepup-Token': 'proof' });
		expect(JSON.stringify(sent)).not.toContain('hunter2');
	});
	test('a refused password and an ended sign-in read differently', async () => {
		await expect(createServerAiConnection(input, rig({ stepup: 401 }).deps, text)).rejects.toThrow('WRONG_PASSWORD');
		await expect(createServerAiConnection(input, rig({ stepup: 401, refreshed: false }).deps, text)).rejects.toThrow('SIGN_IN_AGAIN');
		await expect(createServerAiConnection(input, rig({ create: 401 }).deps, text)).rejects.toThrow('SIGN_IN_AGAIN');
		await expect(createServerAiConnection(input, rig({ create: 403 }).deps, text)).rejects.toThrow('Nope');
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

describe('a server with another address', () => {
	test('a connection made elsewhere is named by its host, and by all of it where only that differs', () => {
		const at = (url: string, origin: string) => madeElsewhere(url, origin);
		expect(at('https://wabi.example/mcp/a', 'https://wabi.example')).toBeNull();
		expect(at('https://old.example/mcp/a', 'https://new.example')).toEqual({ at: 'old.example', here: 'new.example' });
		expect(at('https://wabi.example/mcp/a', 'http://192.168.1.2:3001')).toEqual({ at: 'wabi.example', here: '192.168.1.2:3001' });
		expect(at('http://wabi.example/mcp/a', 'https://wabi.example')).toEqual({ at: 'http://wabi.example', here: 'https://wabi.example' });
		expect(at('nonsense', 'https://wabi.example')).toBeNull();
	});
	test('moving one sends the new address and a proof, and a refusal says why', async () => {
		const ask = { id: 'a/1', origin: 'https://wabi.example', password: 'hunter2' };
		const { deps, sent } = rig();
		expect((await moveAiConnection(ask, deps, text)).url).toBe('https://wabi.example/mcp/a1');
		expect(sent.map(({ url, init }) => [url, init.body])).toEqual([['https://wabi.example/api/ai-connections/a%2F1/move', '{"origin":"https://wabi.example"}']]);
		expect(sent[0].init.headers).toMatchObject({ Authorization: 'Bearer fresh', 'X-Stepup-Token': 'proof' });
		await expect(moveAiConnection(ask, rig({ stepup: 401 }).deps, text)).rejects.toThrow('WRONG_PASSWORD');
		await expect(moveAiConnection(ask, rig({ create: 404 }).deps, text)).rejects.toThrow('Nope');
	});
});

describe('connecting an AI to the whole server', () => {
	/** A small server: it makes one connection and keeps the rooms of its bot. */
	function server(options: { stepup?: number; create?: number; closed?: string[] } = {}) {
		const granted: string[] = [], sent: string[] = [];
		let proofs = 0;
		const deps = {
			refresh: async () => true, token: () => 'fresh', wait: async () => {}, now: () => 1_000_000,
			stepup: async () => { proofs++; if (options.stepup) throw Object.assign(new Error('refused'), { status: options.stepup }); return 'proof'; },
			fetch: async (url: string, init: RequestInit) => {
				const path = url.replace('https://wabi.example', ''), body = init.body ? JSON.parse(String(init.body)) : null;
				sent.push(`${init.method} ${path} ${init.body ?? ''}`.trim());
				if (path === '/api/ai-connections/server') return Response.json(options.create ? { error: 'Nope' } : { id: 'a1', app: 'codex', url: 'https://wabi.example/mcp/a1', botUserId: 7 }, { status: options.create ?? 200 });
				if (init.method === 'POST') {
					expect((init.headers as Record<string, string>)['X-Stepup-Token']).toBe('proof');
					if (options.closed?.includes(body.channelId)) return Response.json({ error: 'This is a human space; make it an AI space before letting a bot in' }, { status: 400 });
					granted.push(body.channelId);
					return Response.json({});
				}
				return Response.json({ botUserId: 7, channels: granted.map((channelId) => ({ channelId, name: channelId, kind: 'Text', rights: 'answer' })), privateChatCount: 0 });
			}
		};
		return { deps, sent, proofs: () => proofs };
	}
	const ask = (rooms: string[], isCurrent = () => true) => ({ origin: 'https://wabi.example', app: 'codex' as const, password: 'hunter2', rooms: rooms.map((id) => ({ id, from: 'none' as const, to: 'answer' as const })), isCurrent });

	test('one password makes the invite and saves the chosen rooms', async () => {
		const { deps, sent, proofs } = server({ closed: ['ch_3'] });
		const made = await createServerAiConnection(ask(['ch_1', 'ch_3']), deps, text);
		expect(made.connection.url).toBe('https://wabi.example/mcp/a1');
		expect(proofs()).toBe(1);
		expect(sent[0]).toBe('POST /api/ai-connections/server {"app":"codex","origin":"https://wabi.example"}');
		expect(sent[1]).toBe('POST /api/bot/ais/rights {"botUserId":7,"channelId":"ch_1","rights":"answer"}');
		if (made.rooms?.kind !== 'done') throw new Error('not saved');
		expect([...made.rooms.access.rooms.keys()]).toEqual(['ch_1']);
		expect(made.rooms.failed).toEqual([{ id: 'ch_3', wanted: 'answer', reason: 'humanSpace' }]);
		expect(sent.join()).not.toContain('hunter2');
	});
	test('a name of its own is sent only when there is one', async () => {
		const { deps, sent } = server();
		await createServerAiConnection({ ...ask([]), name: 'rosie' }, deps, text);
		expect(sent[0]).toBe('POST /api/ai-connections/server {"app":"codex","origin":"https://wabi.example","name":"rosie"}');
	});
	test('no chosen room sends nothing about rooms, and neither does an owner who has gone elsewhere', async () => {
		for (const input of [ask([]), ask(['ch_1'], () => false)]) {
			const { deps, sent } = server();
			expect((await createServerAiConnection(input, deps, text)).rooms).toBeNull();
			expect(sent).toHaveLength(1);
		}
	});
	test('a wrong password makes nothing', async () => {
		const { deps, sent } = server({ stepup: 401 });
		await expect(createServerAiConnection(ask(['ch_1']), deps, text)).rejects.toThrow('WRONG_PASSWORD');
		expect(sent).toEqual([]);
		await expect(createServerAiConnection(ask(['ch_1']), server({ create: 403 }).deps, text)).rejects.toThrow('Nope');
	});
	test('a new channel offers the AIs of the whole server, and none when they cannot be read', async () => {
		const answer = (body: unknown, status = 200) => (async () => Response.json(body, { status })) as unknown as typeof fetch;
		expect(await connectedServerAis('https://w.example', 't', answer({ connections: [{ app: 'codex', botName: 'codex-2' }, { app: 'claude' }] }))).toEqual(['codex-2', 'Claude']);
		expect(await connectedServerAis('https://w.example', 't', answer({ error: 'no' }, 403))).toEqual([]);
		expect(await connectedServerAis('https://w.example', 't', answer({}))).toEqual([]);
		expect(['text', 'forum', 'wiki', 'planning', 'category', 'voice'].map(aiCanUse)).toEqual([true, true, true, true, false, false]);
	});
	test('each server gets its own name in the AI app', () => {
		expect(serverSetupLine('codex', 'https://wabi.example/mcp/a1')).toBe('codex mcp add wabi-wabi-example --url https://wabi.example/mcp/a1');
		expect(serverSetupLine('codex', 'http://localhost:3001/mcp/a1')).toBe('codex mcp add wabi-localhost-3001 --url http://localhost:3001/mcp/a1');
		expect(serverSetupLine('codex', 'https://wabi.example/mcp/a2', 'Rosie')).toBe('codex mcp add wabi-rosie-wabi-example --url https://wabi.example/mcp/a2');
		expect(serverSetupLine('chatgpt', 'https://wabi.example/mcp/a1')).toBe('https://wabi.example/mcp/a1');
		expect(serverSetupLine('other', forSmallModel('https://wabi.example/mcp/a1'), 'Rosie')).toBe('https://wabi.example/mcp/a1?short');
	});
	test('the texts say the limits, and use the same values in every language', () => {
		const all = Object.values(en.ai_list).join(' ');
		for (const part of ['never reaches other private chats, groups or human spaces', 'only the channels they can open themselves', 'privately message that person, and nobody else', 'you choose there whether AI can use it']) expect(all).toContain(part);
		const values = (texts: Record<string, string>) => Object.fromEntries(Object.entries(texts).map(([key, value]) => [key, [...value.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort()]));
		for (const locale of [es, th]) {
			expect(values(locale.server_ai)).toEqual(values(en.server_ai));
			expect(values(locale.connect_ai)).toEqual(values(en.connect_ai));
			expect(values(locale.ai_list)).toEqual(values(en.ai_list));
			expect(values(locale.bot_rooms)).toEqual(values(en.bot_rooms));
		}
	});
});
