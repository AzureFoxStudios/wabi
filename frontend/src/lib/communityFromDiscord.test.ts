import { describe, expect, test } from 'bun:test';
import { askTemplate, blueprintFromDiscord, DiscordTemplateError, keepChanges, readTemplate, sameTemplate, templateCode } from './communityFromDiscord';
import en from './i18n/locales/en.json';

const VIEW = 1 << 10, SEND = 1 << 11, CONNECT = 1 << 20, ALL = VIEW | SEND | CONNECT;
const rule = (id: number, allow: number, deny: number) => ({ id, type: 0, allow_new: String(allow), deny_new: String(deny) });
const hidden = (...open: number[]) => [rule(0, 0, VIEW), ...open.map((id) => rule(id, VIEW, 0))];
let position = 0;
const channel = (id: number, type: number, name: string, parent: number | null = null, rules: unknown[] = [], more = {}) =>
	({ id, type, name, topic: null, position: position++, parent_id: parent, nsfw: false, permission_overwrites: rules, ...more });
const role = (id: number, name: string, rights: number | string = 0) => ({ id, name, permissions_new: String(rights) });
const answer = (channels: unknown[], roles: unknown[] = []) => ({ name: 'The Raft', serialized_source_guild: { name: 'x', roles: [role(0, '@everyone', ALL), ...roles], channels } });
const move = (channels: unknown[], roles: unknown[] = [], options = {}) => blueprintFromDiscord(readTemplate(answer(channels, roles)), options);
const why = (work: () => unknown) => { try { work(); return ''; } catch (error) { return (error as DiscordTemplateError).why; } };

describe('the link of a template', () => {
	test('every way Discord writes it, and nothing but the code is used', () => {
		for (const link of ['https://discord.new/hgM48av5Q69A', 'discord.new/hgM48av5Q69A', 'https://discord.com/template/hgM48av5Q69A?x=1', ' hgM48av5Q69A ']) expect(templateCode(link)).toBe('hgM48av5Q69A');
	});
	test('an address with steps up cannot leave the place we ask', () => {
		expect(templateCode('https://discord.new/../../users')).toBe('users');
		expect(why(() => templateCode('https://discord.new/a%2F..%2Fusers'))).toBe('no_link');
	});
	test('an invitation is named, another address is refused', () => {
		expect(why(() => templateCode('https://discord.gg/abcdef'))).toBe('invite');
		expect(why(() => templateCode('https://discord.com/invite/abcdef'))).toBe('invite');
		for (const link of ['https://evil.example/template/abc', 'https://discord.new/', 'hello there', '', 'https://discord.com.evil.example/template/abc']) expect(why(() => templateCode(link)), link).toBe('no_link');
	});
	test('one question, without a key, and what went wrong in words we have', async () => {
		const asked: [string, RequestInit][] = [];
		const ask = (status: number, body: unknown) => (async (url: string, init: RequestInit) => { asked.push([url, init]); return new Response(JSON.stringify(body), { status }); }) as unknown as typeof fetch;
		expect((await askTemplate('discord.new/abc', ask(200, answer([channel(1, 0, 'a')])))).name).toBe('The Raft');
		expect(asked[0][0]).toBe('https://discord.com/api/guilds/templates/abc');
		expect(asked[0][1].credentials).toBe('omit');
		const missed = (work: Promise<unknown>) => work.then(() => '', (error: DiscordTemplateError) => error.why);
		expect(await missed(askTemplate('abc', ask(404, {})))).toBe('not_found');
		expect(await missed(askTemplate('abc', ask(429, {})))).toBe('busy');
		expect(await missed(askTemplate('abc', ask(500, {})))).toBe('no_answer');
		expect(await missed(askTemplate('abc', ask(200, [])))).toBe('strange');
		expect(await missed(askTemplate('abc', (async () => { throw new TypeError('offline'); }) as unknown as typeof fetch))).toBe('no_answer');
		const words = en.community_setup as Record<string, string>;
		for (const code of ['invite', 'no_link', 'not_found', 'busy', 'no_answer', 'strange']) expect(words[`discord_${code}`]).toBeTruthy();
		for (const code of ['several_roles', 'shut_out', 'adults', 'power', 'some_wrote', 'now_writable', 'shortened', 'renamed', 'skipped']) expect(words[`discord_look_${code}`]).toContain('{names}');
		expect(words.who_roles).toContain('{names}');
	});
});

describe('from a template to a plan', () => {
	test('folders, kinds, topics and the order Discord shows', () => {
		const { blueprint, look } = move([
			channel(1, 4, 'Later', null, [], { position: 2 }), channel(2, 4, 'First', null, [], { position: 1 }),
			channel(3, 2, 'Talk', 2, [], { position: 0 }), channel(4, 0, 'plans', 2, [], { position: 5, topic: 'What we\nbuild' }),
			channel(5, 0, 'loose', null, [], { position: 9 }), channel(6, 5, 'news', 1), channel(7, 15, 'ideas', 1), channel(8, 13, 'stage', 1)
		]);
		expect(blueprint.name).toBe('The Raft');
		const names = new Map(blueprint.rooms.map((room) => [room.key, room.name]));
		expect(blueprint.rooms.map((room) => [room.kind, room.name, room.parent ? names.get(room.parent) : ''])).toEqual([
			['text', 'loose', ''], ['folder', 'First', ''], ['text', 'plans', 'First'], ['voice', 'Talk', 'First'],
			['folder', 'Later', ''], ['announcement', 'news', 'Later'], ['forum', 'ideas', 'Later'], ['voice', 'stage', 'Later']
		]);
		expect(blueprint.rooms[2].description).toBe('What we build');
		// Members, never "everyone": guests without an account did not exist there.
		expect(blueprint.rooms.every((room) => room.access?.who === 'members')).toBe(true);
		expect(look).toEqual([]);
	});

	const crew = role(1, 'Crew'), captain = role(2, 'Captain'), mod = role(3, 'Mod', VIEW | (1 << 1)), admin = role(4, 'Boss', 1 << 3);

	test('a closed channel stays closed: one role, several, only mods, only admins', () => {
		const { blueprint, look } = move([
			channel(1, 0, 'crew', null, hidden(1)), channel(2, 0, 'both', null, hidden(1, 2)), channel(3, 0, 'crew and mods', null, hidden(1, 3)),
			channel(4, 0, 'mods', null, hidden(3)), channel(5, 0, 'admins', null, hidden())
		], [crew, captain, mod, admin]);
		expect(blueprint.rooms.map((room) => room.access)).toEqual([{ who: 'role', role: 'r1' }, { who: 'role', roles: ['r1', 'r2'] }, { who: 'role', role: 'r1' }, { who: 'moderators' }, { who: 'admins' }]);
		expect(look.find(({ code }) => code === 'several_roles')).toBeUndefined();
		expect(look.find(({ code }) => code === 'power')?.names).toEqual(['Mod', 'Boss']);
		// The role that opens something is seen by its holders and staff only.
		expect(blueprint.roles.map((one) => [one.name, one.hidden, one.selfAssignable])).toEqual([['Crew', true, false], ['Captain', true, false], ['Mod', false, false], ['Boss', false, false]]);
		// Two rooms for the same roles still make those two roles, not a third.
		expect(blueprint.roles.filter((one) => one.hidden).map((one) => one.name)).toEqual(['Crew', 'Captain']);
	});

	test('two rooms for Crew or Captain keep those two roles, and a role that cannot write is named', () => {
		const { blueprint, look } = move([
			channel(1, 0, 'deck', null, hidden(1, 2)), channel(2, 0, 'hold', null, hidden(1, 2)),
			channel(3, 0, 'log', null, [rule(0, 0, VIEW | SEND), rule(1, VIEW | SEND, 0), rule(2, VIEW, SEND)])
		], [crew, captain]);
		expect(blueprint.rooms.map((room) => room.access)).toEqual([{ who: 'role', roles: ['r1', 'r2'] }, { who: 'role', roles: ['r1', 'r2'] }, { who: 'role', roles: ['r1', 'r2'] }]);
		expect(blueprint.roles.map((one) => one.name)).toEqual(['Crew', 'Captain']);
		expect(look.find(({ code }) => code === 'some_wrote')?.names).toEqual(['log']);
		expect(blueprint.rooms[2].kind).toBe('text');
	});

	test('nobody of the named roles could write: that is an announcement room', () => {
		const { blueprint } = move([channel(1, 0, 'orders', null, [rule(0, 0, VIEW | SEND), rule(1, VIEW, SEND), rule(2, VIEW, SEND)])], [crew, captain]);
		expect(blueprint.rooms[0]).toMatchObject({ kind: 'announcement', access: { who: 'role', roles: ['r1', 'r2'] } });
	});

	test('a role whose name is invisible gets a name people can read', () => {
		const { blueprint, look } = move([channel(1, 0, 'hall')], [role(1, '\u200b\u200b'), role(2, '\u3164'), role(3, 'Crew')]);
		expect(blueprint.roles.map((one) => one.name)).toEqual(['Role', 'Role 2', 'Crew']);
		expect(look.find(({ code }) => code === 'renamed')?.names).toEqual(['Role → Role', 'Role → Role 2']);
	});

	test('the role everybody got when they came in opens rooms for members, and is not needed any more', () => {
		const channels = [channel(1, 0, 'hall', null, hidden(1)), channel(2, 0, 'hall two', null, hidden(1, 2)), channel(3, 0, 'bridge', null, hidden(2))];
		const before = move(channels, [crew, captain]);
		expect(before.openers.map(({ name }) => name)).toEqual(['Crew', 'Captain']);
		const after = move(channels, [crew, captain], { everybody: '1' });
		expect(after.blueprint.rooms.map((room) => room.access)).toEqual([{ who: 'members' }, { who: 'members' }, { who: 'role', role: 'r2' }]);
		expect(after.look.find(({ code }) => code === 'several_roles')).toBeUndefined();
		expect(after.blueprint.roles.map((one) => one.name)).toEqual(['Captain']);
		expect(after.openers).toEqual(before.openers);
	});

	test('a voice channel people see and may not enter stays shut', () => {
		const { blueprint } = move([channel(1, 2, 'locked', null, [rule(0, 0, CONNECT), rule(1, CONNECT, 0)])], [crew]);
		expect(blueprint.rooms[0].access).toEqual({ who: 'role', role: 'r1' });
	});

	test('read and not write is an announcement room; who else wrote there is named', () => {
		const { blueprint, look } = move([
			channel(1, 0, 'rules', null, [rule(0, 0, SEND)]), channel(2, 0, 'log', null, [rule(0, 0, SEND), rule(1, SEND, 0)]), channel(3, 15, 'answers', null, [rule(0, 0, SEND)]),
			channel(4, 0, 'crew reads', null, [rule(0, 0, VIEW | SEND), rule(1, VIEW, 0)])
		], [crew]);
		expect(blueprint.rooms.map((room) => room.kind)).toEqual(['announcement', 'announcement', 'forum', 'announcement']);
		expect(look.find(({ code }) => code === 'some_wrote')?.names).toEqual(['log']);
		expect(look.find(({ code }) => code === 'now_writable')?.names).toEqual(['answers']);
	});

	test('in doubt closed: age-restricted rooms, and unknown kinds are left out and named', () => {
		const { blueprint, look } = move([channel(1, 0, 'grown-ups', null, [], { nsfw: true }), channel(2, 99, 'future'), channel(3, 0, 'quiet', null, [rule(1, 0, VIEW)])], [role(1, 'Muted')]);
		expect(blueprint.rooms.map((room) => [room.name, room.access?.who])).toEqual([['grown-ups', 'moderators'], ['quiet', 'members']]);
		expect(look).toEqual([{ code: 'adults', names: ['grown-ups'] }, { code: 'skipped', names: ['future'] }, { code: 'shut_out', names: ['quiet'] }]);
	});

	test('names the server would refuse: taken, twice, too long, marks that turn a line', () => {
		const { blueprint, look } = move([channel(1, 0, 'x'.repeat(100)), channel(2, 0, 'chat'), channel(3, 0, 'Chat'), channel(4, 2, 'chat'), channel(5, 0, 'a\u202eb')],
			[crew, role(2, 'crew'), role(3, '')], { taken: ['Crew'] });
		expect(blueprint.rooms.map((room) => room.name)).toEqual(['x'.repeat(80), 'chat', 'Chat 2', 'a b', 'chat']);
		expect(blueprint.roles.map((one) => one.name)).toEqual(['Crew 2', 'crew 3', 'Role']);
		expect(look.find(({ code }) => code === 'renamed')?.names).toContain('Crew → Crew 2');
		const keys = [...blueprint.rooms, ...blueprint.roles].map((one) => one.key);
		expect(new Set(keys).size).toBe(keys.length);
		expect(keys.every((key) => /^[a-z0-9-]{1,40}$/.test(key))).toBe(true);
	});

	test('roles that open nothing can stay behind', () => {
		const channels = [channel(1, 0, 'crew', null, hidden(1))];
		expect(move(channels, [crew, role(2, 'Blue')]).idle).toEqual(['Blue']);
		expect(move(channels, [crew, role(2, 'Blue')], { idle: false }).blueprint.roles.map((one) => one.name)).toEqual(['Crew']);
		// Then nothing is said about them either.
		expect(move(channels, [crew, mod], { idle: false, taken: ['Mod'] }).look).toEqual([]);
	});

	test('what the owner changed by hand stays when they answer a question afterwards', () => {
		const channels = [channel(1, 0, 'hall', null, hidden(1)), channel(2, 0, 'bridge', null, hidden(2)), channel(3, 0, 'old', null, hidden(1)), channel(4, 0, 'deck', null, hidden(1))];
		const before = move(channels, [crew, captain]).blueprint, next = move(channels, [crew, captain], { everybody: '1' }).blueprint;
		const now = { ...before, newMembersWait: true, rooms: before.rooms.filter((room) => room.name !== 'old').map((room) =>
			room.name === 'hall' ? { ...room, name: 'Great hall' } : room.name === 'bridge' ? { ...room, access: { who: 'role' as const, role: 'r1' } } : { ...room, access: { who: 'admins' as const } }) };
		const kept = keepChanges(before, now, next, 'r1');
		expect(kept.newMembersWait).toBe(true);
		// The hall follows the answer; the bridge was given to the role that means everybody now; the deck stays as chosen.
		expect(kept.rooms.map((room) => [room.name, room.access])).toEqual([['Great hall', { who: 'members' }], ['bridge', { who: 'members' }], ['deck', { who: 'admins' }]]);
		expect(keepChanges(before, before, next)).toEqual(next);
	});
	test('a room closed by hand stays closed when its role would have stayed behind', () => {
		const channels = [channel(1, 0, 'hall')], blue = role(2, 'Blue');
		const before = move(channels, [blue]).blueprint, next = move(channels, [blue], { idle: false }).blueprint;
		expect(next.roles).toEqual([]);
		const kept = keepChanges(before, { ...before, rooms: [{ ...before.rooms[0], access: { who: 'role', role: 'r1' } }] }, next);
		expect(kept.rooms[0].access).toEqual({ who: 'role', role: 'r1' });
		expect(kept.roles.map((one) => [one.name, one.hidden])).toEqual([['Blue', true]]);
	});
	test('a room the owner gave to two roles stays that way when the role everybody had changes', () => {
		const channels = [channel(1, 0, 'hall', null, hidden(1)), channel(2, 0, 'both', null, hidden(1, 2))];
		const before = move(channels, [crew, captain]).blueprint, next = move(channels, [crew, captain], { everybody: '1' }).blueprint;
		const now = { ...before, rooms: before.rooms.map((room) => room.name === 'both' ? { ...room, access: { who: 'role' as const, roles: ['r1', 'r2'] } } : room) };
		const kept = keepChanges(before, now, next, 'r1');
		expect(kept.rooms.map((room) => [room.name, room.access])).toEqual([['hall', { who: 'members' }], ['both', { who: 'role', roles: ['r1', 'r2'] }]]);
		expect(kept.roles.map((one) => one.name).sort()).toEqual(['Captain', 'Crew']);
	});

	test('who was shut out is told, also somebody with power, and not when another role let them in', () => {
		const shut = (channels: unknown[], options = {}) => move(channels, [crew, captain, mod, admin], options).look.find(({ code }) => code === 'shut_out')?.names;
		expect(shut([channel(1, 0, 'hall', null, [rule(3, 0, VIEW)])])).toEqual(['hall']);
		expect(shut([channel(1, 0, 'hall', null, [rule(4, 0, VIEW)])])).toBeUndefined(); // an administrator sees everything
		expect(shut([channel(1, 0, 'hall', null, [rule(1, 0, SEND)])])).toBeUndefined();
		// Crew has the right itself; Captain takes it away from people who have both.
		const shown = { ...readTemplate(answer([channel(1, 0, 'crew', null, [rule(2, 0, VIEW)])], [role(1, 'Crew', VIEW), captain])) };
		shown.everyone = { ...shown.everyone, rights: 0n };
		expect(blueprintFromDiscord(shown).look).toEqual([{ code: 'shut_out', names: ['crew'] }]);
		// Opened by name for Crew: that wins over what another role forbids.
		expect(shut([channel(1, 0, 'crew', null, [...hidden(1), rule(2, 0, VIEW)])], { everybody: '1' })).toBeUndefined();
	});

	test('a door whose rules cannot be read refuses the template, it does not open', () => {
		const broken = (rules: unknown) => why(() => readTemplate(answer([{ ...channel(1, 0, 'secret'), permission_overwrites: rules }])));
		for (const rules of [null, undefined, 'none', {}, [null], [{ type: 0 }], [{ id: 0, allow_new: '0', deny_new: 'x' }], [{ id: 0, allow_new: '0' }]]) expect(broken(rules), JSON.stringify(rules)).toBe('strange');
		expect(broken([{ id: 0, type: 0, allow: 0, deny: 1024 }])).toBe('');
		// A rule about one person says nothing about a role that has the same number.
		expect(move([channel(1, 0, 'hall', null, [{ ...rule(0, 0, VIEW), type: 1 }])]).blueprint.rooms[0].access).toEqual({ who: 'members' });
	});

	test('a spoiler channel waits like an age-restricted one, and a long topic is cut with a word', () => {
		const { blueprint, look } = move([channel(1, 0, 'endings', null, [], { flags: 1 << 21 }), channel(2, 15, 'ideas', null, [], { topic: 'x'.repeat(4096), flags: 1 << 4 })]);
		expect(blueprint.rooms.map((room) => room.access?.who)).toEqual(['moderators', 'members']);
		expect(blueprint.rooms[1].description?.length).toBe(500);
		expect(look).toEqual([{ code: 'adults', names: ['endings'] }, { code: 'shortened', names: ['ideas'] }]);
	});

	test('the same server again is known as the same', () => {
		const one = answer([channel(1, 0, 'a', null, hidden(1))], [crew]);
		expect(sameTemplate(readTemplate(one), readTemplate(structuredClone(one)))).toBe(true);
		expect(sameTemplate(readTemplate(one), readTemplate(answer([channel(1, 0, 'a')], [crew])))).toBe(false);
	});

	test('rights beyond 32 bits are read from the text, a server without its first role is refused', () => {
		expect(move([channel(1, 0, 'a')], [role(1, 'Timer', '1099511627776')]).look).toEqual([{ code: 'power', names: ['Timer'] }]);
		expect(why(() => readTemplate({ serialized_source_guild: { roles: [], channels: [channel(1, 0, 'a')] } }))).toBe('strange');
	});
});
