import { describe, expect, test } from 'bun:test';
import { parseInvitation } from './hostInvites';
import { canCreateInvites, canShareServerAddress, createGroupLink, createInviteLink, listGroupLinks, withdrawUnanswered } from './inviteLink';

const TOKEN = 'ab'.repeat(32);

describe('invite links in Settings', () => {
	test('only the owner is offered one, as the server allows', () => {
		expect(canCreateInvites('owner')).toBe(true);
		for (const role of ['admin', 'mod', 'member', 'guest', null]) expect(canCreateInvites(role)).toBe(false);
	});

	test('the link is one the join page accepts', async () => {
		const calls: Array<{ url: string; init?: RequestInit }> = [];
		const request = (async (url: string, init?: RequestInit) => {
			calls.push({ url, init });
			return Response.json({ id: 'one', token: TOKEN, expiresAt: 1_800_000_000, uses: 1 });
		}) as unknown as typeof fetch;
		const made = await createInviteLink('https://wabi.example/', 'owner-token', request);
		expect(calls[0].url).toBe('https://wabi.example/api/invites');
		expect(JSON.parse(String(calls[0].init?.body))).toEqual({ expiresInHours: 24 });
		expect(parseInvitation(made.link)).toEqual({ server: 'https://wabi.example', token: TOKEN });
		expect(made.expiresAt).toBe(1_800_000_000_000);
	});

	test('a link whose answer got lost is taken back, and no other one', async () => {
		const asked = 1_800_000_000_000, ends = asked / 1000 + 7 * 86_400, gone: string[] = [];
		const one = { id: 'lost', roleId: null, uses: 1, used: 0, consumed: false, revoked: false, expiresAt: ends + 2 };
		const request = (async (url: string, init?: RequestInit) => {
			if (init?.method === 'DELETE') { gone.push(url.split('/').pop()!); return Response.json({}); }
			return Response.json({ invites: [one, { ...one, id: 'older', expiresAt: ends - 86_400 }, { ...one, id: 'group', roleId: 'a', uses: 30 }, { ...one, id: 'used', consumed: true }] });
		}) as unknown as typeof fetch;
		await withdrawUnanswered('https://wabi.example', 'owner-token', asked, 168, request);
		expect(gone).toEqual(['lost']);
		await withdrawUnanswered('https://wabi.example', 'owner-token', asked, 168, (async () => { throw new TypeError('no line'); }) as unknown as typeof fetch);
	});

	test('one link for a group carries its role and how many people it lets in', async () => {
		let sent: unknown;
		const request = (async (_url: string, init?: RequestInit) => {
			sent = JSON.parse(String(init?.body));
			return Response.json({ id: 'class', token: TOKEN, expiresAt: 1_800_000_000, uses: 30, roleId: 'community-a' });
		}) as unknown as typeof fetch;
		const made = await createGroupLink('https://wabi.example', 'owner-token', { roleId: 'community-a', people: 30, days: 7 }, request);
		expect(sent).toEqual({ expiresInHours: 168, uses: 30, roleId: 'community-a' });
		expect(parseInvitation(made.link).token).toBe(TOKEN);
	});

	test('only links for groups that still let somebody in are listed', async () => {
		const later = Math.floor(Date.now() / 1000) + 3600;
		const one = { id: 'open', roleId: 'a', uses: 30, used: 4, consumed: false, revoked: false, expiresAt: later };
		const request = (async () => Response.json({ invites: [one, { ...one, id: 'full', consumed: true }, { ...one, id: 'withdrawn', revoked: true }, { ...one, id: 'single', roleId: null }, { ...one, id: 'old', expiresAt: 1 }] })) as unknown as typeof fetch;
		expect((await listGroupLinks('https://wabi.example', 'owner-token', request)).map((link) => link.id)).toEqual(['open']);
	});

	test('a refusal keeps the reason', async () => {
		const request = (async () => Response.json({ error: 'Owner access required to manage invitations' }, { status: 403 })) as unknown as typeof fetch;
		await expect(createInviteLink('https://wabi.example', 'admin-token', request)).rejects.toThrow('Owner access required');
	});

	test('an address other people cannot use is caught before an invite is spent on it', () => {
		for (const address of ['http://localhost:3001', 'http://127.0.0.1:3001', 'http://wabi.example']) expect(canShareServerAddress(address)).toBe(false);
		for (const address of ['https://wabi.example', 'http://192.168.1.20:3001']) expect(canShareServerAddress(address)).toBe(true);
	});
});
