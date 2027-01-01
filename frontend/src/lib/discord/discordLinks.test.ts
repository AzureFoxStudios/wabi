import { describe, expect, test } from 'bun:test';
import { discordLink, discordPicture, discordSettings, guildInitials, guildRole, isSnowflake, readChannelLink, readStatus, returnAddress, sortGuilds, type DiscordGuild } from './discordLinks';
import { safeAuthorizeUrl } from './discordApi';
import { askWidget, readWidget } from './discordWidget';

const guild = (over: Partial<DiscordGuild> = {}): DiscordGuild => ({ id: '1047291038472619000', name: 'AI Game Jam', iconUrl: null, bannerUrl: null, owner: false, permissions: '0', members: null, ...over });

describe('addresses', () => {
	test('are built out of numbers only', () => {
		expect(discordLink('1047291038472619000')).toBe('https://discord.com/channels/1047291038472619000');
		expect(discordLink('1', '2')).toBe('https://discord.com/channels/1/2');
		for (const bad of ['', '0', '00', 'abc', '12 34', '123456789012345678901', '../@me', '１２３']) {
			expect(discordLink(bad)).toBeNull();
			expect(discordLink('1', bad)).toBeNull();
		}
		expect(isSnowflake(1047291038472)).toBe(false);
	});

	test('a pasted channel link is read, whichever Discord it was copied from', () => {
		const found = { guildId: '12', channelId: '34' };
		for (const link of ['https://discord.com/channels/12/34', ' discord.com/channels/12/34/ ', 'https://ptb.discord.com/channels/12/34/56', 'https://canary.discord.com/channels/12/34?x=1', 'https://discordapp.com/channels/12/34']) {
			expect(readChannelLink(link)).toEqual(found);
		}
		for (const link of ['', 'https://discord.com/channels/@me/34', 'https://discord.gg/abc', 'https://discord.com/channels/12', 'https://evil.example/channels/12/34', 'https://discord.com.evil.example/channels/12/34', 'http://discord.com/channels/12/34']) {
			expect(readChannelLink(link)).toBeNull();
		}
	});

	test('a picture comes from Discord or not at all', () => {
		expect(discordPicture('https://cdn.discordapp.com/icons/1/a.png?size=64')).toBe('https://cdn.discordapp.com/icons/1/a.png?size=64');
		for (const bad of [null, '', 'http://cdn.discordapp.com/a.png', 'https://cdn.discordapp.com.evil.example/a.png', 'https://me@cdn.discordapp.com/a.png', 'https://cdn.discordapp.com:444/a.png', 'javascript:alert(1)']) {
			expect(discordPicture(bad)).toBeNull();
		}
	});

	test('sign-in opens Discord’s own page, whatever a server answers', () => {
		expect(safeAuthorizeUrl('https://discord.com/oauth2/authorize?client_id=1')).toBe('https://discord.com/oauth2/authorize?client_id=1');
		for (const bad of [undefined, 'https://discord.com/login', 'https://discord.com.evil.example/oauth2/authorize', 'http://discord.com/oauth2/authorize', 'https://a@discord.com/oauth2/authorize']) {
			expect(safeAuthorizeUrl(bad)).toBeNull();
		}
	});
});

describe('the list', () => {
	test('own servers first, the rest by name', () => {
		const names = sortGuilds([guild({ id: '1', name: 'beta 10' }), guild({ id: '2', name: 'Zed', owner: true }), guild({ id: '3', name: 'Beta 9' })]).map((each) => each.name);
		expect(names).toEqual(['Zed', 'Beta 9', 'beta 10']);
	});

	test('what somebody may do there comes from Discord’s bits', () => {
		expect(guildRole(guild({ owner: true }))).toBe('owner');
		expect(guildRole(guild({ permissions: '8' }))).toBe('administrator');
		expect(guildRole(guild({ permissions: '32' }))).toBe('manager');
		expect(guildRole(guild({ permissions: '2248473465835073' }))).toBe('member');
		expect(guildRole(guild({ permissions: null }))).toBe('member');
	});

	test('letters for a server without a picture', () => {
		expect(guildInitials('  ai game jam ')).toBe('AG');
		expect(guildInitials('🎮 zone')).toBe('🎮Z');
		expect(guildInitials(' ')).toBe('?');
	});

	test('an answer is read row by row; what makes no sense is left out', () => {
		const status = readStatus({
			configured: true,
			linked: true,
			account: { id: '5', username: 'mira', globalName: null, avatarUrl: 'https://evil.example/a.png' },
			guilds: [{ id: '1', name: 'One', members: 12, owner: true }, { id: 'x', name: 'Two' }, null, { id: '3', name: ' ' }],
			places: [{ guildId: '1', channelId: '2', name: 'general' }, { guildId: '1', channelId: '../', name: 'x' }],
			linkedAt: '2027-01-01T00:00:00Z'
		});
		expect(status.account).toEqual({ id: '5', username: 'mira', globalName: null, avatarUrl: null });
		expect(status.guilds.map((each) => [each.id, each.members, each.owner])).toEqual([['1', 12, true]]);
		expect(status.places).toEqual([{ guildId: '1', channelId: '2', name: 'general' }]);
		expect(readStatus('nonsense')).toMatchObject({ configured: false, linked: false, account: null, guilds: [], places: [] });
	});
});

describe('the public widget', () => {
	const body = {
		presence_count: 41,
		channels: [{ id: '9', name: 'Late night', position: 2 }, { id: '8', name: 'Lobby', position: 1 }, { id: 'x', name: 'bad' }],
		members: [{ username: 'ana', channel_id: '9', avatar_url: 'https://cdn.discordapp.com/widget-avatars/a' }, { username: 'bo' }]
	};

	test('says who is in which voice channel', () => {
		expect(readWidget(body)).toEqual({
			online: 41,
			voice: [
				{ id: '8', name: 'Lobby', people: [] },
				{ id: '9', name: 'Late night', people: [{ name: 'ana', pictureUrl: 'https://cdn.discordapp.com/widget-avatars/a' }] }
			]
		});
		expect(readWidget({ message: 'x' })).toBeNull();
	});

	test('switched off is something else than no answer, and Discord learns nothing about Wabi', async () => {
		const asked: [string, RequestInit][] = [];
		const answering = (answer: () => Promise<Response>) => ((url: string, init: RequestInit) => { asked.push([url, init]); return answer(); }) as unknown as typeof fetch;
		const { signal } = new AbortController();
		expect(await askWidget('7', signal, answering(async () => new Response('{}', { status: 403 })))).toBe('off');
		expect(await askWidget('7', signal, answering(async () => new Response('', { status: 502 })))).toBeNull();
		expect(await askWidget('7', signal, answering(async () => { throw new TypeError('offline'); }))).toBeNull();
		expect(await askWidget('../7', signal, answering(async () => Response.json(body)))).toBeNull();
		expect(asked).toHaveLength(3);
		expect(asked[0][0]).toBe('https://discord.com/api/guilds/7/widget.json');
		expect(asked[0][1]).toMatchObject({ credentials: 'omit', referrerPolicy: 'no-referrer' });
	});
});

test('the owner gets the address and the settings ready to paste', () => {
	expect(returnAddress('https://wabi.example/')).toBe('https://wabi.example/api/discord/link/callback');
	expect(discordSettings(returnAddress('http://192.168.1.5:8080'))).toBe(
		'WABI_DISCORD_CLIENT_ID=\nWABI_DISCORD_CLIENT_SECRET=\nWABI_DISCORD_REDIRECT_URI=http://192.168.1.5:8080/api/discord/link/callback'
	);
});
