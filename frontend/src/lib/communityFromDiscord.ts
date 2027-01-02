/**
 * Moving in from Discord: the link of a server template becomes a community blueprint
 * (`communityBlueprint.ts`), which the server checks, shows and builds like any other.
 *
 * The owner's own browser asks Discord once, without a key; Discord answers such a question for anybody
 * who has the link. A template holds categories, channels, topics, roles and who may see what. It holds
 * no message, no member and no emoji.
 *
 * Nothing opens further than it was: what Wabi cannot say the same way starts with moderators and is
 * named to the owner. A right a role had over others is never taken along.
 */
import { BLUEPRINT_VERSION, accessRoles, roleAccess, type Access, type Blueprint, type BlueprintRoom, type RoomKind } from './communityBlueprint';

export type DiscordMiss = 'invite' | 'no_link' | 'not_found' | 'busy' | 'no_answer' | 'strange';
export class DiscordTemplateError extends Error {
	constructor(readonly why: DiscordMiss) { super(why); }
}

const HOSTS = new Set(['discord.com', 'www.discord.com', 'ptb.discord.com', 'canary.discord.com', 'discordapp.com']);
const CODE = /^[A-Za-z0-9-]{2,64}$/;

/** The code in a pasted template link. Nothing else of the link is used. */
export function templateCode(raw: string): string {
	const text = raw.trim();
	if (CODE.test(text)) return text;
	let url: URL;
	try { url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`); } catch { throw new DiscordTemplateError('no_link'); }
	const host = url.hostname.toLowerCase(), path = url.pathname.split('/').filter(Boolean);
	if (host === 'discord.gg' || (HOSTS.has(host) && path[0] === 'invite')) throw new DiscordTemplateError('invite');
	const code = host === 'discord.new' ? path[0] : HOSTS.has(host) && path[0] === 'template' ? path[1] : '';
	if (!code || !CODE.test(code)) throw new DiscordTemplateError('no_link');
	return code;
}

interface DiscordRole { id: string; name: string; rights: bigint }
interface DiscordChannel {
	id: string;
	type: number;
	name: string;
	topic: string;
	position: number;
	parent: string | null;
	/** Age-restricted, or a spoiler channel: a door that Wabi does not have. */
	asks: boolean;
	rules: Map<string, { allow: bigint; deny: bigint }>;
}
export interface DiscordTemplate { name: string; everyone: DiscordRole; roles: DiscordRole[]; channels: DiscordChannel[] }

const record = (value: unknown): Record<string, unknown> => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {});
const list = (value: unknown, most: number) => (Array.isArray(value) ? value.slice(0, most).map(record) : []);
const id = (value: unknown) => (typeof value === 'number' || typeof value === 'string' ? String(value) : '');
const words = (value: unknown) => (typeof value === 'string' ? value : '');
/**
 * Rights are longer than a number here holds, so Discord writes them as text beside the old field.
 * One that cannot be read refuses the template: a door whose lock nobody can read must not count as open.
 */
function rights(from: Record<string, unknown>, field: string): bigint {
	const text = String(from[`${field}_new`] ?? from[field] ?? '');
	if (!/^\d{1,30}$/.test(text)) throw new DiscordTemplateError('strange');
	return BigInt(text);
}
/** Who may and may not, by role. Rules for single people (type 1) are left out: nobody comes along here. */
function rulesOf(value: unknown): DiscordChannel['rules'] {
	if (!Array.isArray(value)) throw new DiscordTemplateError('strange');
	const rules: DiscordChannel['rules'] = new Map();
	for (const rule of value.map(record)) {
		if (!id(rule.id)) throw new DiscordTemplateError('strange');
		const read = { allow: rights(rule, 'allow'), deny: rights(rule, 'deny') };
		if (Number(rule.type) !== 1) rules.set(id(rule.id), read);
	}
	return rules;
}
/** "Spoiler channel": people open it on purpose. Templates did not always have this field. */
const SPOILER = 1 << 21;

/** What Discord answered, as far as it is needed. */
export function readTemplate(value: unknown): DiscordTemplate {
	const answer = record(value), guild = record(answer.serialized_source_guild);
	const roles = list(guild.roles, 300).map((role) => ({ id: id(role.id), name: words(role.name), rights: rights(role, 'permissions') })).filter((role) => role.id);
	const everyone = roles.find((role) => role.id === '0') ?? roles.find((role) => role.name === '@everyone');
	const channels = list(guild.channels, 1000).map((channel) => ({
		id: id(channel.id),
		type: Number(channel.type),
		name: words(channel.name),
		topic: words(channel.topic),
		position: Number(channel.position) || 0,
		parent: channel.parent_id === null || channel.parent_id === undefined ? null : id(channel.parent_id),
		asks: Boolean(channel.nsfw) || (Number(channel.flags) & SPOILER) !== 0,
		rules: rulesOf(channel.permission_overwrites)
	})).filter((channel) => channel.id);
	// Without the role everybody has, nobody can say who may see what.
	if (!everyone || !channels.length) throw new DiscordTemplateError('strange');
	return { name: words(answer.name) || words(guild.name), everyone, roles: roles.filter((role) => role !== everyone), channels };
}

/** Whether Discord gave the same server again. Rights are numbers JSON does not know, rules are a Map. */
export function sameTemplate(a: DiscordTemplate, b: DiscordTemplate): boolean {
	const text = (one: DiscordTemplate) => JSON.stringify(one, (_key, value) => (typeof value === 'bigint' ? String(value) : value instanceof Map ? [...value] : value));
	return text(a) === text(b);
}

const PATIENCE = 20_000;
/** One question to Discord. It learns the address of this browser and which template was asked for. */
export async function askTemplate(link: string, ask: typeof fetch = fetch): Promise<DiscordTemplate> {
	const code = templateCode(link);
	let response: Response;
	try {
		response = await ask(`https://discord.com/api/guilds/templates/${code}`, { credentials: 'omit', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(PATIENCE) });
	} catch { throw new DiscordTemplateError('no_answer'); }
	// An answer nobody reads to its end keeps its connection.
	if (!response.ok) void response.body?.cancel().catch(() => {});
	if (response.status === 404) throw new DiscordTemplateError('not_found');
	if (response.status === 429) throw new DiscordTemplateError('busy');
	if (!response.ok) throw new DiscordTemplateError('no_answer');
	let value: unknown;
	try { value = await response.json(); } catch { throw new DiscordTemplateError('strange'); }
	return readTemplate(value);
}

/* ---------------------------------------------------------------- who could do what */

const KICK = 1n << 1n, BAN = 1n << 2n, ADMINISTRATOR = 1n << 3n, MANAGE_CHANNELS = 1n << 4n, MANAGE_SERVER = 1n << 5n;
const VIEW = 1n << 10n, SEND = 1n << 11n, MANAGE_MESSAGES = 1n << 13n, CONNECT = 1n << 20n, MANAGE_ROLES = 1n << 28n, TIME_OUT = 1n << 40n;
const POWER = KICK | BAN | ADMINISTRATOR | MANAGE_CHANNELS | MANAGE_SERVER | MANAGE_MESSAGES | MANAGE_ROLES | TIME_OUT;
const VOICE = 2, CATEGORY = 4, STAGE = 13;
const KINDS: Record<number, RoomKind> = { 0: 'text', [VOICE]: 'voice', [CATEGORY]: 'folder', 5: 'announcement', [STAGE]: 'voice', 15: 'forum', 16: 'forum' };

/** As Discord works it out for somebody with these roles and no other: what one role allows beats what another forbids. */
function may(template: DiscordTemplate, channel: DiscordChannel, roles: DiscordRole[], need: bigint): boolean {
	let has = roles.reduce((sum, role) => sum | role.rights, template.everyone.rights);
	if (has & ADMINISTRATOR) return true;
	const everyone = channel.rules.get(template.everyone.id);
	if (everyone) has = (has & ~everyone.deny) | everyone.allow;
	let allow = 0n, deny = 0n;
	for (const role of roles) {
		const rule = channel.rules.get(role.id);
		if (rule) { allow |= rule.allow; deny |= rule.deny; }
	}
	has = (has & ~deny) | allow;
	return (has & need) === need;
}

/* ---------------------------------------------------------------- the plan */

/** Things the owner should look at, each with the rooms or roles it is about. */
export interface DiscordRemark {
	code: 'several_roles' | 'shut_out' | 'adults' | 'power' | 'some_wrote' | 'now_writable' | 'shortened' | 'renamed' | 'skipped';
	names: string[];
}
export interface FromDiscord {
	blueprint: Blueprint;
	look: DiscordRemark[];
	/** Roles that opened something, to answer "which one did everybody have?". */
	openers: { id: string; name: string }[];
	/** Names of the roles that open no room in this plan: colours, games, pronouns. */
	idle: string[];
	/** The key of the role everybody had. It stands for members here. */
	common: string;
}

/** The marks the server refuses in a name, and line breaks. */
const plain = (text: string) => text.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]+/g, ' ').replace(/ {2,}/g, ' ').trim();
const cut = (text: string, most: number) => [...text].slice(0, most).join('').trim();
const same = (name: string) => name.split(/\s+/).filter(Boolean).join(' ').toLowerCase();
/** Hangul fillers and the blank braille cell look empty, and format marks do too. */
const FILLER = /[\u115F\u1160\u3164\uFFA0\u2800]/;
const readable = (text: string) => [...plain(text)].some((ch) => !/\p{Default_Ignorable_Code_Point}|\s/u.test(ch) && !FILLER.test(ch));
const shown = (text: string, fallback: string) => (readable(text) ? plain(text) : fallback);
const MOST_ROOM_ROLES = 64;

/** `name`, or the first of "name 2", "name 3" … that nobody has. */
function free(name: string, most: number, taken: Set<string>): string {
	let next = cut(name, most);
	for (let n = 2; taken.has(same(next)); n++) next = `${cut(name, most - ` ${n}`.length)} ${n}`;
	taken.add(same(next));
	return next;
}

/**
 * `everybody`: the role everybody had who was let in. What it opened is open to members here.
 * `idle`: whether roles that open no room come along.
 * `taken`: names of roles this server has already; a second role of that name would be refused.
 */
export function blueprintFromDiscord(template: DiscordTemplate, { everybody = '', idle = true, taken = [] as string[] } = {}): FromDiscord {
	const found = new Map<DiscordRemark['code'], string[]>();
	const say = (code: DiscordRemark['code'], name: string) => void found.set(code, [...(found.get(code) ?? []), name]);

	const roleNames = new Set(taken.map(same)), names = new Map<string, string>();
	for (const role of template.roles) names.set(role.id, free(shown(role.name, 'Role'), 40, roleNames));
	const key = (role: DiscordRole) => `r${template.roles.indexOf(role) + 1}`;
	const ordinary = template.roles.filter((role) => !(role.rights & POWER));
	const opened = new Set<DiscordRole>();
	const common = template.roles.find((role) => role.id === everybody) ?? null;

	const answer = (channel: DiscordChannel, name: string): Access => {
		// Who sees a voice channel and may not enter it does not get in here either.
		const need = channel.type === VOICE || channel.type === STAGE ? VIEW | CONNECT : VIEW;
		const all = may(template, channel, [], need), had = common && may(template, channel, [common], need) ? [common] : [];
		const inside = template.roles.filter((role) => may(template, channel, [role], need));
		if (!all) for (const role of inside) if (ordinary.includes(role)) opened.add(role);
		if (channel.asks) { say('adults', name); return { who: 'moderators' }; }
		/** Another role on top took the room away from somebody who has these. A plan here cannot say that. */
		const shutOut = (has: DiscordRole[]) => {
			const bases = has.length ? has.map((one) => [one]) : [[] as DiscordRole[]];
			if (bases.some((base) => template.roles.some((role) => !may(template, channel, [...base, role], need)))) say('shut_out', name);
		};
		if (all || had.length) { shutOut(had); return { who: 'members' }; }
		const without = inside.filter((role) => ordinary.includes(role));
		if (without.length > MOST_ROOM_ROLES) { say('several_roles', `${name} (${without.map((role) => names.get(role.id)).join(', ')})`); return { who: 'moderators' }; }
		if (without.length) { shutOut(without); return roleAccess(without.map((role) => key(role))); }
		// Only those with power over others, or only admins.
		return { who: inside.some((role) => !(role.rights & ADMINISTRATOR)) ? 'moderators' : 'admins' };
	};
	const named = (access: Access) => accessRoles(access).map((role) => template.roles[Number(role.slice(1)) - 1]).filter(Boolean);
	/** Whether somebody who opens the room here could also write in it there. */
	const wrote = (channel: DiscordChannel, access: Access): boolean => {
		if (access.who === 'moderators' || access.who === 'admins') return true;
		if (access.who === 'role') return named(access).some((role) => may(template, channel, [role], SEND));
		return may(template, channel, [], SEND) || (common !== null && may(template, channel, [common], SEND));
	};
	/** Some of the roles that open it could write there, and some could not. */
	const someWrote = (channel: DiscordChannel, access: Access) => {
		const roles = named(access);
		return roles.length > 1 && roles.some((role) => may(template, channel, [role], SEND)) && roles.some((role) => !may(template, channel, [role], SEND));
	};

	const roomNames = new Map<string, Set<string>>();
	const rooms: BlueprintRoom[] = [];
	const add = (channel: DiscordChannel, folder: BlueprintRoom | null): BlueprintRoom | null => {
		const was = shown(channel.name, 'Room');
		let kind: RoomKind | undefined = KINDS[channel.type];
		if (!kind) { say('skipped', was); return null; }
		const access = answer(channel, was);
		if (kind === 'text' && !wrote(channel, access)) {
			// Everybody reads and few write: that is an announcement room here.
			kind = 'announcement';
			if (ordinary.some((role) => role !== common && may(template, channel, [role], VIEW | SEND))) say('some_wrote', was);
		} else if (kind === 'text' && someWrote(channel, access)) say('some_wrote', was);
		else if (kind === 'forum' && !wrote(channel, access)) say('now_writable', was);
		const place = `${folder?.key ?? ''}|${kind}`;
		if (!roomNames.has(place)) roomNames.set(place, new Set());
		const name = free(shown(channel.name, 'Room'), 80, roomNames.get(place)!);
		if (name !== was) say('renamed', `${was} → ${name}`);
		const topic = plain(channel.topic), description = cut(topic, 500);
		if (description !== topic) say('shortened', name);
		const room: BlueprintRoom = { key: `d${rooms.length + 1}`, kind, name, ...(description ? { description } : {}), ...(folder ? { parent: folder.key } : {}), access };
		rooms.push(room);
		return room;
	};

	// As Discord draws it: first what stands in no category, then one category after the other; voice below the rest.
	const categories = template.channels.filter((channel) => channel.type === CATEGORY).sort((a, b) => a.position - b.position);
	const known = new Set(categories.map((channel) => channel.id));
	const spoken = (channel: DiscordChannel) => Number(channel.type === VOICE || channel.type === STAGE);
	const within = (parent: string | null) => template.channels.filter((channel) => channel.type !== CATEGORY && (known.has(channel.parent ?? '') ? channel.parent : null) === parent)
		.sort((a, b) => spoken(a) - spoken(b) || a.position - b.position);
	for (const channel of within(null)) add(channel, null);
	for (const category of categories) {
		const folder = add(category, null);
		for (const channel of within(category.id)) add(channel, folder);
	}

	const used = new Set(rooms.flatMap((room) => accessRoles(room.access)));
	const unused = template.roles.filter((role) => role !== common && !used.has(key(role)));
	const roles = template.roles.filter((role) => used.has(key(role)) || (idle && unused.includes(role))).map((role) => {
		const raw = plain(role.name), was = shown(role.name, 'Role'), name = names.get(role.id)!;
		if (name !== raw) say('renamed', `${readable(role.name) ? raw : was} → ${name}`);
		if (role.rights & POWER) say('power', name);
		return { key: key(role), name, selfAssignable: false, hidden: used.has(key(role)) };
	});
	return {
		blueprint: { version: BLUEPRINT_VERSION, name: cut(plain(template.name), 80) || 'Discord', roles, rooms },
		look: [...found].map(([code, about]) => ({ code, names: about })),
		openers: [...opened].map((role) => ({ id: role.id, name: names.get(role.id)! })),
		idle: unused.map((role) => names.get(role.id)!),
		common: common ? key(common) : ''
	};
}

/**
 * The owner changed the plan by hand (`now`, made from `before`) and then answered one of the questions
 * above, which gives `next`. What they changed stays; a room has the same key in all three.
 * `common` is the key of the role everybody had: a room they gave to it is for members then.
 */
export function keepChanges(before: Blueprint, now: Blueprint, next: Blueprint, common = ''): Blueprint {
	const was = new Map(before.rooms.map((room) => [room.key, room])), is = new Map(now.rooms.map((room) => [room.key, room]));
	const roles = new Map(next.roles.map((role) => [role.key, role]));
	const sameAccess = (a?: Access, b?: Access) => JSON.stringify(a) === JSON.stringify(b);
	const rooms = next.rooms.flatMap((room) => {
		const old = was.get(room.key), own = is.get(room.key);
		if (!old) return [room];
		if (!own) return [];
		const { access, ...rest } = room;
		let opens = sameAccess(old.access, own.access) ? access : own.access;
		const held = accessRoles(opens);
		if (held.length === 1 && held[0] === common) opens = { who: 'members' };
		// A role they gave a room to comes along, whatever else stays behind. Without it the room would open again.
		for (const key of accessRoles(opens)) {
			if (roles.has(key)) continue;
			const needed = now.roles.find((role) => role.key === key);
			if (needed) roles.set(needed.key, { ...needed, hidden: true });
		}
		return [{ ...rest, name: own.name === old.name ? room.name : own.name, ...(opens ? { access: opens } : {}) }];
	});
	return { ...next, ...(now.newMembersWait ? { newMembersWait: true } : {}), roles: [...roles.values()], rooms };
}
