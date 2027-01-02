import { expect, test } from 'bun:test';
import { PlainProblem } from './hosting/plainProblem';
import { parseJoinAddress } from './hostInvites';
import { communityPathAt, communityServerBefore, hasForeignScheme, serverMeantBy } from './serverAddress';

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
const status = (communityPath: string | null) => json({ setupRequired: false, communityPath });

test('a scheme other than http or https is not a server name; a host and port still is', () => {
	for (const value of ['ftp://files.example.org', 'mailto:me@example.org', 'javascript:alert(1)', 'ws://wabi.example.org']) {
		expect(hasForeignScheme(value), value).toBe(true);
	}
	for (const value of ['http://wabi.example.org', 'https://wabi.example.org', 'localhost:3001', '192.168.1.20:3001', 'chat.example:8443', '[fd00::2]:3001', 'wabi.example.org']) {
		expect(hasForeignScheme(value), value).toBe(false);
	}
});

test('the setup answer tells where the community is, and anything else is no answer', async () => {
	const calls: string[] = [];
	const ask = (body: unknown, ok = true) => async (url: string) => {
		calls.push(url);
		return json(body, ok ? 200 : 500);
	};
	expect(await communityPathAt('https://wabi.example.org', ask({ setupRequired: false, communityPath: '/Test/' }))).toBe('/test');
	expect(calls).toEqual(['https://wabi.example.org/api/setup/status']);
	expect(await communityPathAt('https://wabi.example.org', ask({ setupRequired: false }))).toBeNull();
	expect(await communityPathAt('https://wabi.example.org', ask({ setupRequired: false, communityPath: null }))).toBeNull();
	expect(await communityPathAt('https://wabi.example.org', ask({ setupRequired: false, communityPath: '/bad path' }))).toBeNull();
	expect(await communityPathAt('https://wabi.example.org', ask({ setupRequired: false }, false))).toBeUndefined();
	expect(await communityPathAt('https://wabi.example.org', async () => { throw new Error('no signal'); })).toBeUndefined();
	expect(await communityPathAt('https://wabi.example.org', async () => new Response('<html>', { status: 200 }))).toBeUndefined();
});

test('only a place the server says is its community comes off the address', async () => {
	const seen: string[] = [];
	const confirmed = async (url: string, options?: RequestInit) => {
		seen.push(url);
		expect(options?.redirect).toBe('error');
		return status('/test');
	};
	expect(await communityServerBefore('https://wabi.example.org/test', confirmed)).toBe('https://wabi.example.org');
	expect(await communityServerBefore('https://wabi.example.org/Test/', confirmed)).toBe('https://wabi.example.org');
	expect(seen).toEqual(['https://wabi.example.org/api/setup/status', 'https://wabi.example.org/api/setup/status']);
	for (const answer of [{ setupRequired: false, communityPath: null }, { setupRequired: false }, { setupRequired: false, communityPath: '/other' }]) {
		expect(await communityServerBefore('https://wabi.example.org/privacy', async () => json(answer))).toBeNull();
	}
});

test('a genuine reverse-proxy prefix stays before a confirmed place', async () => {
	const seen: string[] = [];
	const ask = async (url: string) => {
		seen.push(url);
		return status('/test');
	};
	expect(await communityServerBefore('https://wabi.example.org/wabi/test', ask)).toBe('https://wabi.example.org/wabi');
	expect(seen).toEqual(['https://wabi.example.org/wabi/api/setup/status']);
	expect(await communityServerBefore('https://wabi.example.org/wabi', async (url) => {
		seen.push(url);
		return status(null);
	})).toBeNull();
	expect(seen.at(-1)).toBe('https://wabi.example.org/api/setup/status');
});

test('a plain origin asks the server nothing', async () => {
	let calls = 0;
	const never = async () => { calls += 1; throw new Error('should not ask'); };
	expect(await communityServerBefore('https://wabi.example.org', never)).toBeNull();
	expect(await communityServerBefore('https://wabi.example.org/', never)).toBeNull();
	expect(calls).toBe(0);
});

test('a typed address names the server that answers, and none when nobody does', async () => {
	const at = (...servers: string[]) => async (url: string) => {
		const server = url.replace('/api/setup/status', '');
		if (!servers.includes(server)) throw new Error('nobody there');
		return status(server.endsWith('/wabi') ? null : '/test');
	};
	expect(await serverMeantBy('https://wabi.example.org/test', at('https://wabi.example.org'))).toBe('https://wabi.example.org');
	// Behind a proxy Wabi lives at the typed address itself, and in front of it is something else or nothing.
	expect(await serverMeantBy('https://example.org/wabi', at('https://example.org/wabi'))).toBe('https://example.org/wabi');
	expect(await serverMeantBy('https://example.org/wabi/test', at('https://example.org/wabi'))).toBe('https://example.org/wabi/test');
	expect(await serverMeantBy('https://wabi.example.org/test', at())).toBeNull();
	// Nothing to find out: it is opened, and shows by itself whether somebody is there.
	expect(await serverMeantBy('https://wabi.example.org', async () => { throw new Error('should not ask'); })).toBe('https://wabi.example.org');
});

test('the hosting form accepts a community address only once the server confirms its place', async () => {
	const confirmed = async () => status('/test');
	expect(await parseJoinAddress('wabi.example.org/test', confirmed)).toBe('https://wabi.example.org');
	expect(await parseJoinAddress('https://wabi.example.org/Test/', confirmed)).toBe('https://wabi.example.org');
	expect(await parseJoinAddress('https://wabi.example.org', async () => { throw new Error('should not ask'); })).toBe('https://wabi.example.org');
	await expect(parseJoinAddress('https://wabi.example.org/privacy', async () => status(null))).rejects.toThrow('Use the server origin only');
	await expect(parseJoinAddress('https://wabi.example.org/wrong', async () => status('/test'))).rejects.toThrow('Use the server origin only');
});

test('a community address whose server is away says so, in plain words', async () => {
	const offline = async () => { throw new Error('no signal'); };
	const trouble = async (address: string) => {
		try { await parseJoinAddress(address, offline); } catch (error) { return error; }
		throw new Error('should have refused');
	};
	for (const [address, text] of [
		['https://wabi.example.org/test', 'join_page.problem_unreachable'],
		['http://192.168.1.20:3001/test', 'join_page.problem_unreachable_home']
	]) {
		const error = await trouble(address);
		expect(error).toBeInstanceOf(PlainProblem);
		expect(error).toMatchObject({ text });
	}
});

test('a foreign scheme is refused before asking anyone', async () => {
	let calls = 0;
	const never = async () => { calls += 1; throw new Error('should not ask'); };
	await expect(parseJoinAddress('ftp://files.example.org', never)).rejects.toThrow('Enter a Wabi invitation or server address');
	expect(calls).toBe(0);
});
