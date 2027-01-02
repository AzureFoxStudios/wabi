import { expect, test } from 'bun:test';
import type { BotRoomDeps } from './botRoomAccess';
import { closedRooms, closedToBots, isHere, makeAddress, makeBot, newAddress, newKey, tryAddress } from './ordinaryBots';

const text = { password: 'WRONG_PASSWORD', signIn: 'SIGN_IN_AGAIN', setup: 'FAILED' };
const place = { origin: 'https://w.example', isCurrent: () => true };

/** A small server that remembers what it was sent. `broken` gives a path another answer. */
function server(broken: Record<string, [number, unknown]> = {}, stepup = 0) {
	const sent: { path: string; body: unknown; proof: string | undefined }[] = [], given: { channelId: string; rights: string }[] = [];
	let proofs = 0;
	const deps: BotRoomDeps = {
		refresh: async () => true, token: () => 'fresh', wait: async () => {}, now: () => 1_000_000,
		stepup: async (_origin, _token, password) => { proofs++; if (stepup) throw Object.assign(new Error('refused'), { status: stepup }); return `proof of ${password.length}`; },
		fetch: async (url, init) => {
			const path = url.replace('https://w.example/api/bot/', ''), headers = init.headers as Record<string, string>, body = init.body ? JSON.parse(String(init.body)) : null;
			sent.push({ path, body, proof: headers['X-Stepup-Token'] });
			const bad = broken[path];
			if (bad) return new Response(JSON.stringify(bad[1]), { status: bad[0] });
			if (path === 'ais/rights') given.push(body);
			return new Response(JSON.stringify(
				path === 'create' ? { botUserId: 7, botToken: 'KEY', username: body.username }
				: path === 'rotate' ? { botUserId: 7, botToken: 'KEY2' }
				: path.startsWith('addresses') ? { botUserId: 8, address: '/api/hooks/a/s', github: '/api/hooks/a/s/github' }
				: path.startsWith('channel-access') ? { botUserId: 7, channels: given.map(({ channelId, rights }) => ({ channelId, name: channelId, kind: 'Text', rights })), privateChatCount: 0 }
				: {}
			));
		}
	};
	return { deps, sent, proofs: () => proofs };
}
const wanted = { name: 'dice', picture: '/uploads/d.png', password: 'hunter2', rooms: [{ id: '12', from: 'none' as const, to: 'answer' as const }] };

test('one password makes the bot, gives it its picture and its channels', async () => {
	const { deps, sent, proofs } = server();
	const made = await makeBot(place, wanted, deps, text);
	expect([made.id, made.key, made.pictureMissed, made.rooms?.kind]).toEqual([7, 'KEY', false, 'done']);
	expect(sent.map(({ path }) => path)).toEqual(['create', 'picture', 'ais/rights', 'channel-access?botUserId=7']);
	expect([proofs(), sent[0].proof, sent[2].proof]).toEqual([1, 'proof of 7', 'proof of 7']);
	expect(JSON.stringify(sent)).not.toContain('hunter2');
});

test('once the bot is there its key reaches the owner, whatever fails after that', async () => {
	const { deps } = server({ picture: [500, {}], 'ais/rights': [500, {}], 'channel-access?botUserId=7': [500, {}] });
	const made = await makeBot(place, wanted, deps, text);
	expect([made.key, made.pictureMissed, made.rooms?.kind]).toEqual(['KEY', true, 'unread']);
});

test('a wrong password, an ended sign-in and a refusal read differently, and nothing is made', async () => {
	const wrong = server({}, 401);
	await expect(makeBot(place, wanted, wrong.deps, text)).rejects.toThrow('WRONG_PASSWORD');
	expect(wrong.sent).toEqual([]);
	await expect(makeBot(place, wanted, server({ create: [401, {}] }).deps, text)).rejects.toThrow('SIGN_IN_AGAIN');
	await expect(makeBot(place, wanted, server({ create: [409, { error: 'Taken' }] }).deps, text)).rejects.toThrow('Taken');
	await expect(makeBot(place, wanted, server({ create: [502, '<html>'] }).deps, text)).rejects.toThrow('FAILED');
});

test('an address comes back whole, and trying it needs no password', async () => {
	const { deps, sent, proofs } = server();
	const whole = { address: 'https://w.example/api/hooks/a/s', github: 'https://w.example/api/hooks/a/s/github' };
	expect(await makeAddress(place, { name: 'news', picture: null, password: 'p', room: '12' }, deps, text)).toEqual({ id: 8, address: whole });
	expect(sent[0].body).toEqual({ username: 'news', channelId: '12' });
	expect(await newAddress(place, 8, 'p', deps, text)).toEqual(whole);
	expect(await newKey(place, 7, 'p', deps, text)).toBe('KEY2');
	expect(proofs()).toBe(3);
	await tryAddress(place, 8, deps, text);
	expect([proofs(), sent.at(-1)]).toEqual([3, { path: 'addresses/try', body: { botUserId: 8 }, proof: undefined }]);
});

test('human spaces and channels for staff or a role are known before anything is offered, and not knowing is told apart', async () => {
	const center = 'https://w.example/api/server-center/';
	const marks = { unreadable: false, default: 'ai', rooms: { '1': { mode: null, effective: 'ai' }, '2': { mode: 'human', effective: 'human' }, '6': { mode: 'human', effective: 'human' } } };
	const answers = async (status: number, body: unknown, spaces: [number, unknown] = [200, marks]) =>
		closedRooms(place, server({ [`${center}channel-gates`]: [status, body], [`${center}ai-spaces`]: spaces }).deps);
	const known = await answers(200, { minRoles: { '1': 'member', '2': 'moderator', '3': 'admin' }, roleIds: { '4': ['bakers'], '5': [], '3': ['bakers'] } });
	expect([...known ?? []].sort()).toEqual([['2', 'staff'], ['3', 'staff'], ['4', 'role'], ['6', 'human']]);
	const open = { minRoles: {}, roleIds: {} };
	expect(await answers(200, open, [200, { default: 'ai', rooms: {} }])).toEqual(new Map());
	expect([await answers(200, open, [503, { error: 'no' }]), await answers(200, open, [200, { unreadable: true, default: null, rooms: {} }])]).toEqual([null, null]);
	expect([await answers(403, { error: 'no' }), await answers(200, {}), await answers(200, '<html>')]).toEqual([null, null, null]);
	expect(await closedRooms(place, { ...server().deps, token: () => null })).toBeNull();
	expect(await closedRooms(place, { ...server().deps, fetch: async () => { throw new Error('offline'); } })).toBeNull();
});

test('a voice room is closed with the ones around it, and a Live Project only for an address', () => {
	const room = (id: string, type: string, parentId?: string, autoDeleteAfter?: string) => ({ id, type, parentId, autoDeleteAfter }) as Parameters<typeof closedToBots>[0];
	const rooms = [
		room('bridge', 'voice', 'folder'), room('stairs', 'voice', 'bridge'), room('booth', 'voice', 'stairs'), room('notes', 'text', 'bridge'),
		room('folder', 'category'), room('open', 'voice', 'folder'), room('ring', 'voice', 'round'), room('round', 'voice', 'ring'),
		room('garden', 'planning', undefined, 'live'), room('depot', 'lore', undefined, 'live'), room('talk', 'text', undefined, 'live'), room('bakers', 'text')
	];
	const closed = new Map<string, 'human' | 'role' | 'staff'>([['bridge', 'staff'], ['folder', 'staff'], ['bakers', 'role'], ['stairs', 'human']]);
	const why = (address: boolean) => Object.fromEntries(rooms.map((one) => [one.id, closedToBots(one, rooms, closed, address)]).filter(([, reason]) => reason));
	const both = { bridge: 'staff', stairs: 'staff', booth: 'staff', folder: 'staff', talk: 'live', bakers: 'role' };
	expect(why(false)).toEqual(both);
	expect(why(true)).toEqual({ ...both, garden: 'live', depot: 'live' });
	expect(closedToBots(rooms[1], rooms, null)).toBeNull();
});

test('the page says that a bot is here only when its new key was used', () => {
	const made = { id: 7, missed: [], humanLeftOut: false, key: 'KEY' };
	expect([isHere({ keyMadeAt: 5, keyUsed: false }, made), isHere({ keyMadeAt: 5, keyUsed: true }, made)]).toEqual([false, true]);
	// The list is still the one from before the new key: it speaks of the old one.
	const again = { ...made, key: 'KEY2', replaced: 5 };
	expect([isHere({ keyMadeAt: 5, keyUsed: true }, again), isHere({ keyMadeAt: 9, keyUsed: false }, again), isHere({ keyMadeAt: 9, keyUsed: true }, again)]).toEqual([false, false, true]);
});
