// A made-up Discord server as Discord gives it out for the link of a server template:
// GET https://discord.com/api/guilds/templates/<code>. Names, ids and rights are invented; the shape is Discord's.
const VIEW = 1n << 10n, SEND = 1n << 11n, CONNECT = 1n << 20n, KICK = 1n << 1n, ADMINISTRATOR = 1n << 3n;
const ALL = VIEW | SEND | CONNECT;
const role = (id, name, rights, color = 0) => ({ id, name, color, hoist: id > 0, mentionable: false, permissions: Number(rights & 0x7fffffffn), permissions_new: String(rights) });
const rule = (id, allow, deny) => ({ id, type: 0, allow: Number(allow), deny: Number(deny), allow_new: String(allow), deny_new: String(deny) });
const MEMBER = 1, BUILDER = 2, BLUE = 3, MODERATOR = 4, CAPTAIN = 5;
const closed = (...open) => [rule(0, 0n, VIEW), ...open.map((id) => rule(id, VIEW, 0n))];
let last = 0;
const channel = (type, name, parent_id, permission_overwrites = [], more = {}) => ({ id: ++last, type, name, topic: null, position: last, parent_id, nsfw: false, bitrate: 64000, user_limit: 0, rate_limit_per_user: 0, permission_overwrites, ...more });
const folder = (name, rules) => channel(4, name, null, rules);

const start = folder('Start here', []);
const rooms = [start,
	channel(0, 'rules', start.id, [rule(0, 0n, SEND)], { topic: 'Short ones' }),
	channel(0, 'say-hello', start.id)];
const raft = folder('The raft', closed(MEMBER));
rooms.push(raft,
	channel(0, 'general', raft.id, closed(MEMBER)),
	channel(0, 'plans', raft.id, closed(MEMBER, BUILDER), { topic: 'What we build next' }),
	channel(15, 'ideas', raft.id, closed(MEMBER)),
	channel(2, 'Deck', raft.id, closed(MEMBER)));
const workshop = folder('Workshop', closed(BUILDER));
rooms.push(workshop, channel(0, 'tools', workshop.id, closed(BUILDER)), channel(13, 'Show and tell', workshop.id, closed(BUILDER)));
const crew = folder('Crew only', closed(MODERATOR));
rooms.push(crew, channel(0, 'mod-talk', crew.id, closed(MODERATOR)), channel(0, 'keys', crew.id, closed()));

export const TEMPLATE_CODE = 'rAfTcReW2027';
export const TEMPLATE_LINK = `https://discord.new/${TEMPLATE_CODE}`;
export const template = {
	code: TEMPLATE_CODE, name: 'Raft crew', description: null, usage_count: 0, is_dirty: null,
	serialized_source_guild: {
		name: 'Raft crew', description: null, preferred_locale: 'en-US', verification_level: 1, system_channel_id: null,
		roles: [role(0, '@everyone', ALL), role(MEMBER, 'Member', 0n), role(BUILDER, 'Builder', 0n, 0xe67e22), role(BLUE, 'Blue', 0n, 0x3498db), role(MODERATOR, 'Moderator', KICK), role(CAPTAIN, 'Captain', ADMINISTRATOR)],
		channels: rooms
	}
};

/** Discord for one page or context: knows this one template. `asked` collects the questions. */
export async function discordTemplates(target, asked = []) {
	await target.route('https://discord.com/**', (route) => {
		const request = route.request();
		asked.push({ url: request.url(), method: request.method(), headers: request.headers() });
		const known = request.url().endsWith(`/api/guilds/templates/${TEMPLATE_CODE}`);
		return route.fulfill({ status: known ? 200 : 404, headers: { 'access-control-allow-origin': '*' }, json: known ? template : { message: 'Unknown Guild Template', code: 10057 } });
	});
	return asked;
}
