import { describe, expect, test } from 'bun:test';
import {
	DISCORD_SCOPES,
	DISCORD_WEB_HOME,
	discordWebHome,
	guildInitials,
	guildRole,
	guildWebLink,
	isSnowflake,
	normalizeDiscordStatus,
	permissionBits,
	pickSelectedGuild,
	safeDiscordImageUrl,
	sortGuilds,
	type DiscordGuild
} from './discordLinks';

const guild = (over: Partial<DiscordGuild> = {}): DiscordGuild => ({
	id: '1047291038472619000',
	name: 'AI Game Jam',
	iconUrl: null,
	owner: false,
	permissions: '0',
	...over
});

describe('the two scopes the link asks for', () => {
	test('are identify and guilds, in that order', () => {
		expect([...DISCORD_SCOPES]).toEqual(['identify', 'guilds']);
	});
});

describe('a server link', () => {
	test('is built from a snowflake only', () => {
		expect(guildWebLink('1047291038472619000')).toBe('https://discord.com/channels/1047291038472619000');
	});

	test('is refused for anything that is not a snowflake', () => {
		for (const bad of ['', '0', '00', 'abc', '12 34', '123456789012345678901', '../@me', '１２３']) {
			expect(guildWebLink(bad)).toBeNull();
		}
	});

	test('keeps the person on Discord\u2019s own host', () => {
		expect(discordWebHome()).toBe(DISCORD_WEB_HOME);
		expect(DISCORD_WEB_HOME.startsWith('https://discord.com/')).toBe(true);
	});

	test('knows a snowflake', () => {
		expect(isSnowflake('1047291038472619000')).toBe(true);
		expect(isSnowflake(1047291038472619000 as unknown)).toBe(false);
		expect(isSnowflake('0000')).toBe(false);
	});
});

describe('a picture address', () => {
	test('is used only when Discord\u2019s image hosts gave it', () => {
		expect(safeDiscordImageUrl('https://cdn.discordapp.com/icons/1/abc.png?size=64')).toBe(
			'https://cdn.discordapp.com/icons/1/abc.png?size=64'
		);
		expect(safeDiscordImageUrl('https://media.discordapp.net/icons/1/abc.png')).not.toBeNull();
	});

	test('is refused for another host, a plain address, or credentials', () => {
		for (const bad of [
			'https://example.com/icon.png',
			'https://cdn.discordapp.com.evil.test/icon.png',
			'http://cdn.discordapp.com/icon.png',
			'https://user:pass@cdn.discordapp.com/icon.png',
			'javascript:alert(1)',
			'',
			null,
			42
		]) {
			expect(safeDiscordImageUrl(bad)).toBeNull();
		}
	});
});

describe('a role in a server', () => {
	test('comes from what Discord sent, and decides nothing', () => {
		expect(guildRole(guild({ owner: true, permissions: '0' }))).toBe('owner');
		expect(guildRole(guild({ permissions: '8' }))).toBe('administrator');
		expect(guildRole(guild({ permissions: '32' }))).toBe('manager');
		expect(guildRole(guild({ permissions: '40' }))).toBe('administrator');
		expect(guildRole(guild({ permissions: '104324673' }))).toBe('member');
		expect(guildRole(guild({ permissions: '0' }))).toBe('member');
		expect(guildRole(guild({ permissions: null }))).toBe('member');
		expect(guildRole(guild({ permissions: 'not-bits' }))).toBe('member');
	});

	test('reads bits that do not fit a number', () => {
		// 1 << 63 is past Number.MAX_SAFE_INTEGER; Discord still sends it as a decimal string.
		expect(permissionBits('9223372036854775807')).toBe(9223372036854775807n);
		expect(permissionBits('8')).toBe(8n);
		expect(permissionBits(undefined)).toBe(0n);
		expect(permissionBits('-8')).toBe(0n);
	});
});

describe('letters for a server with no picture', () => {
	test('take the first letter of its first two words', () => {
		expect(guildInitials('AI Game Jam')).toBe('AG');
		expect(guildInitials('Friends')).toBe('F');
		expect(guildInitials('  redot   dev  ')).toBe('RD');
		expect(guildInitials('')).toBe('?');
	});

	test('count characters rather than bytes', () => {
		// Two Thai words: the vowel sign of each is its own character, and both stay.
		expect(guildInitials('ไทย แล็บ')).toBe('ไแ');
	});
});

describe('the server list', () => {
	test('puts the servers this person runs first, then asks by name', () => {
		const list = [
			guild({ id: '3', name: 'zeta', permissions: '0' }),
			guild({ id: '1', name: 'Alpha', owner: true }),
			guild({ id: '2', name: 'beta', permissions: '32' })
		];
		expect(sortGuilds(list).map((one) => one.name)).toEqual(['Alpha', 'beta', 'zeta']);
	});

	test('never reorders what the server sent for the person to look at', () => {
		const list = [guild({ id: '1', name: 'Alpha' }), guild({ id: '2', name: 'Beta' })];
		const sorted = sortGuilds(list);
		expect(list.map((one) => one.name)).toEqual(['Alpha', 'Beta']);
		expect(sorted).not.toBe(list);
	});

	test('opens the remembered server, or the first one when it is gone', () => {
		const list = [guild({ id: '1', name: 'Alpha' }), guild({ id: '2', name: 'Beta' })];
		expect(pickSelectedGuild(list, '2')?.name).toBe('Beta');
		expect(pickSelectedGuild(list, 'gone')?.name).toBe('Alpha');
		expect(pickSelectedGuild(list, null)?.name).toBe('Alpha');
		expect(pickSelectedGuild([], '2')).toBeNull();
	});
});

describe('an answer from the server', () => {
	test('is read into the shape the screens use', () => {
		const status = normalizeDiscordStatus({
			configured: true,
			redirectUri: 'https://wabi.example/api/discord/link/callback',
			linked: true,
			account: { id: '5', username: 'mira', globalName: 'Mira', avatarUrl: null },
			guilds: [
				{ id: '2', name: 'Beta', iconUrl: null, owner: false, permissions: '0' },
				{ id: '1', name: 'Alpha', iconUrl: null, owner: true, permissions: '0' }
			],
			linkedAt: '2026-12-31T10:00:00Z',
			scopes: ['identify', 'guilds']
		});
		expect(status.linked).toBe(true);
		expect(status.guilds.map((one) => one.name)).toEqual(['Alpha', 'Beta']);
		expect(status.account?.username).toBe('mira');
		expect(status.scopes).toEqual(['identify', 'guilds']);
	});

	test('is empty rather than wrong when a server says nothing', () => {
		const status = normalizeDiscordStatus(null);
		expect(status).toEqual({
			configured: false,
			redirectUri: null,
			linked: false,
			account: null,
			guilds: [],
			linkedAt: null,
			scopes: []
		});
	});

	test('drops a server without an id or a name, and long names end at 100', () => {
		const status = normalizeDiscordStatus({
			linked: true,
			guilds: [
				{ id: '', name: 'No id' },
				{ id: '1', name: '   ' },
				{ id: '2', name: 'x'.repeat(400) }
			]
		} as never);
		expect(status.guilds).toHaveLength(1);
		expect(status.guilds[0].name).toHaveLength(100);
	});

	test('says not linked unless the server said linked', () => {
		expect(normalizeDiscordStatus({ linked: 'yes' } as never).linked).toBe(false);
	});
});
