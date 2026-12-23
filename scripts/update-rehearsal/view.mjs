// What a client sees, as every kind of person, in a form two servers can be
// compared by: every door that only reads (from the generated route table),
// the live connection with every message of every room, and every file.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { once, together } from './client.mjs';

const table = JSON.parse(await readFile(new URL('../../docs/audits/authz-routes.json', import.meta.url))).routes;
// Not asked: doors that fetch from other machines, or that carry somebody away from the app.
const LEFT_OUT = /^\/(image-proxy|url-preview|steam\/(link|library)|lan\/discover)/;
const reading = [...new Set(table.filter(({ method, path }) => method === 'GET' && !LEFT_OUT.test(path)).map(({ path }) => `/api${path}`))].sort();

/** Everybody who looks. `nobody` has not signed in. */
export const VIEWERS = ['owner', 'admin_one', 'admin_two', 'moderator', 'member_01', 'member_02', 'member_03', 'member_04', 'member_05', 'member_07', 'member_08', 'member_10', 'member_25', 'guest', 'bot_helper', 'bot_news', 'bot_off', 'nobody'];

/** All values an id in an address can take, by the word in the address and the door it is in. */
function choices(world, path, word) {
	const { rooms, ids, people } = world;
	const every = Object.values(rooms);
	const persons = ['owner', 'admin_one', 'member_01', 'member_02', 'member_05', 'member_08', 'member_10', 'guest', 'bot_helper'].map(name => people[name].id);
	const lists = {
		channel_id: every, parent_id: every, board_id: [rooms.board, `channel:${rooms.board}`, rooms.lobby], file_id: [ids.boardFile], thread_id: [ids.thread], page_id: [ids.page, ids.childPage],
		revision_id: ids.revisions ?? [], work_id: ids.works, incident_id: [ids.incident], task_id: ids.cards, hash: [ids.blob], session_id: [ids.field], user_id: persons, room_id: [rooms.voice], key: POLICIES, run_id: ids.runs
	};
	if (word !== 'id') return lists[word] ?? [];
	if (path.startsWith('/api/channels')) return every;
	if (path.startsWith('/api/albums')) return [...ids.albums, ids.privateAlbum];
	if (path.startsWith('/api/user/profile') || path.startsWith('/api/games')) return persons;
	if (path.startsWith('/api/addons')) return ['lore', 'tailcat', 'steam', 'payments'];
	return [];
}
export const POLICIES = ['payments_access', 'runtime_tuning', 'frontend_app_metadata', 'auth_policy', 'upload_limits', 'download_limits', 'community_node_access', 'community_node_announcements', 'translator_assist', 'staff_peer_actions', 'ai_space_marking', 'bot_blob_downloads', 'bots_paused', 'bot_activity_log', 'guest_profile_images', 'guest_default_media'];

export function doors(world) {
	const list = [];
	for (const path of reading) {
		let forms = [path];
		for (const [whole, word] of path.matchAll(/\{([a-z_]+)\}/g)) forms = forms.flatMap(form => choices(world, path, word).map(value => form.replace(whole, encodeURIComponent(value))));
		list.push(...forms);
	}
	const { rooms, ids, people } = world;
	for (const [scope, id] of [['channel', rooms.gallery], ['channel', rooms.group_readable], ['channel', rooms.lobby]]) list.push(`/api/albums?scopeType=${scope}&scopeId=${id}`);
	for (const bot of ['bot_helper', 'bot_news', 'bot_off']) list.push(`/api/bot/channel-access?botUserId=${people[bot].id}`, `/api/bot/audit?botUserId=${people[bot].id}&limit=200`);
	list.push(`/api/admin/uploads?channel_id=${rooms.lobby}`, '/api/public/auth-policy', '/health', '/livez', '/readyz');
	return [...new Set(list)];
}
/** Doors of the table for which no made-up id exists; printed so nobody thinks they were tried. */
export const doorsNotTried = world => reading.filter(path => [...path.matchAll(/\{([a-z_]+)\}/g)].some(([, word]) => !choices(world, path, word).filter(Boolean).length));

const digest = value => createHash('sha256').update(value).digest('hex');

export async function look(world, server, { viewers = VIEWERS, only = () => true } = {}) {
	await server.guests;
	const seen = {};
	const list = doors(world).filter(only);
	for (const name of viewers) {
		const person = world.people[name];
		const mine = (seen[name] = {});
		const signed = person ? { Authorization: `${person.bot ? 'Bot' : 'Bearer'} ${person.token}` } : {};
		await together(list, 12, async path => {
			const answer = await fetch(server.origin + path, { headers: signed, redirect: 'manual' });
			const raw = Buffer.from(await answer.arrayBuffer());
			const type = answer.headers.get('content-type') ?? '';
			let body = digest(raw);
			if (type.includes('json') && raw.length) { try { body = JSON.parse(raw); } catch { body = raw.toString(); } }
			else if (type.startsWith('text/plain')) body = raw.toString();
			mine[path] = { status: answer.status, body };
		});
		for (const [key, file] of Object.entries(world.files)) {
			const answer = await fetch(server.origin + file.url, { headers: signed });
			const raw = Buffer.from(await answer.arrayBuffer());
			mine[`file ${key}`] = { status: answer.status, body: answer.ok ? digest(raw) : raw.toString().slice(0, 300) };
			// Asked of the server only here: it must give back the very bytes that were put in.
			if (answer.ok && digest(raw) !== file.sha256) mine[`file ${key}`].body = `NOT THE BYTES THAT WERE UPLOADED: ${digest(raw)}`;
		}
		if (name === 'nobody') continue;
		mine.live = await live(world, person);
	}
	return seen;
}

/** Rooms with more messages than this are kept as one line per message. */
async function live(world, person) {
	try { await person.connect(); } catch (error) { person.disconnect(); return { connected: false, why: String(error.message).replace(/\d+ seconds/, 'time') }; }
	const { init } = person;
	const mine = { connected: true, init: { ...init, session: undefined, users: undefined }, rooms: {} };
	for (const [event, answer] of [['get-emojis', 'emojis-list'], ['get-role-definitions', 'role-definitions-updated'], ['get-badge-catalog', 'badge-catalog']]) {
		mine[answer] = await person.ask(event, undefined, answer, undefined).catch(() => 'no answer');
	}
	for (const [room, id] of Object.entries(world.rooms)) {
		const opened = once(person.socket, 'channel-messages', value => value.channelId === id);
		const refused = once(person.socket, 'join-error', value => value.channelId === id);
		opened.catch(() => {}); refused.catch(() => {});
		person.socket.emit('join-channel', id);
		const answer = await Promise.race([opened, refused]).catch(() => ({ error: 'no answer' }));
		if (answer.error) { mine.rooms[room] = { refused: answer.error }; continue; }
		const history = await person.wholeHistory(id);
		mine.rooms[room] = { shown: byId(answer.messages), all: byId(history), order: digest(history.map(message => message.id).join()), count: history.length };
		if (person.device) {
			const clear = {};
			for (const message of history) if (message.text?.startsWith?.('wabi-e2ee-v1:')) clear[message.id] = await person.unwhisper(id, message.text).catch(error => `cannot be opened: ${error.message}`);
			if (Object.keys(clear).length) mine.rooms[room].opened = clear;
		}
	}
	person.disconnect();
	return mine;
}
const byId = messages => Object.fromEntries(messages.map(message => [message.id, message]));

/** Lists become maps by their own id, so one lost entry is one difference and not a shifted list. */
function shape(value) {
	if (Array.isArray(value)) {
		const key = ['id', 'messageId', 'message_id', 'channel_id', 'channelId', 'userId', 'user_id', 'dbUserId', 'roleName', 'filename', 'hash', 'name', 'key', 'kind', 'role'].find(word => value.length && value.every(entry => entry && typeof entry === 'object' && entry[word] !== undefined) && new Set(value.map(entry => entry[word])).size === value.length);
		if (!key) return value.map(shape);
		return { '(how many)': value.length, '(in this order)': value.map(entry => String(entry[key])).join(' '), ...Object.fromEntries(value.map(entry => [`#${entry[key]}`, shape(entry)])) };
	}
	if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, shape(entry)]));
	return value;
}

/** Every single difference between two pictures: who, which door, where in the answer, before and after. */
export function differences(before, after) {
	const found = [];
	const walk = (path, was, now) => {
		if (Object.is(was, now)) return;
		if (was && now && typeof was === 'object' && typeof now === 'object') {
			for (const key of new Set([...Object.keys(was), ...Object.keys(now)])) walk([...path, key], was[key], now[key]);
			return;
		}
		found.push({ path, was, now });
	};
	for (const who of new Set([...Object.keys(before), ...Object.keys(after)])) {
		const [was, now] = [before[who] ?? {}, after[who] ?? {}];
		for (const door of new Set([...Object.keys(was), ...Object.keys(now)])) {
			const from = found.length;
			walk([], shape(was[door]), shape(now[door]));
			for (const entry of found.slice(from)) Object.assign(entry, { who, door });
		}
	}
	return found;
}

/** The same difference for many people or many rooms, told once. */
export function grouped(list, world) {
	const names = new Map(Object.entries(world.rooms).map(([name, id]) => [String(id), `<room ${name}>`]));
	const plain = text => { let out = String(text); for (const [id, name] of names) out = out.split(encodeURIComponent(id)).join('<room>').split(id).join('<room>'); return out; };
	const groups = new Map();
	for (const entry of list) {
		const door = plain(entry.door).replace(/[0-9a-f]{8}-[0-9a-f-]{27}|[0-9a-f]{32,64}|(?<=[/=])\d+/g, '<id>');
		const where = entry.path.map(step => plain(step).replace(/^#.*/, '#').replace(/^(?=.*\d)[0-9a-zA-Z_-]{18,}$/, '<id>')).join('.');
		const key = `${door} | ${where}`;
		const group = groups.get(key) ?? { door, where, who: new Set(), times: 0, was: entry.was, now: entry.now, example: entry };
		group.who.add(entry.who); group.times++; groups.set(key, group);
	}
	return [...groups.values()];
}

/**
 * The first picture must really show what was put in: a comparison of two
 * servers that both lost a thing would find no difference. Returns what is missing.
 */
export function missingFromPicture(world, seen) {
	const { rooms: R, ids: I, messages: M, people: P } = world;
	const missing = [];
	const has = (what, ok) => { if (!ok) missing.push(what); };
	const lobby = seen.member_01.live.rooms.lobby.all, gone = ['deleted', 'deleted_with_file', 'removed_by_staff'];
	for (const [key, { id, room }] of Object.entries(M)) {
		const who = { members_only: 'owner', mods_only: 'moderator', admins_only: 'admin_one', inside: 'owner' }[room] ?? 'member_01';
		const there = Boolean(seen[who].live.rooms[room]?.all?.[id]);
		has(`message ${key} ${gone.includes(key) ? 'is still there' : 'is not there'}`, there === !(gone.includes(key) || ['live', 'minute'].includes(room)));
	}
	has('an edited text', lobby[M.question.id]?.text === 'Who brings the big cake?');
	has('two pins', Object.values(lobby).filter(message => message.isPinned).length === 2);
	has('three reactions', JSON.stringify(seen.member_01[`/api/channels/${R.lobby}/reactions`]).split(M.question.id).length === 4);
	has('a quoted message', JSON.stringify(lobby[M.answer.id]?.replyTo ?? '').includes(M.question.id));
	has('several files in one message', lobby[M.several_files.id]?.files?.length === 2);
	has('the GIF', lobby[M.gif.id]?.gifUrl); has('the place', lobby[M.place.id]?.entities?.length === 1);
	has('the opened secret', Object.values(seen.member_02.live.rooms.dm_secret.opened ?? {}).includes('the secret of the tomatoes'));
	has('the opened group secret', Object.values(seen.member_01.live.rooms.group_secret.opened ?? {}).includes('meet behind the shed'));
	has('all chat of the long room', seen.member_01.live.rooms.long.count === 100);
	const body = (who, door) => JSON.stringify(seen[who][door]?.body ?? seen[who][door] ?? '');
	for (const [what, who, door, words] of [
		['the wiki', 'member_01', `/api/wiki/${R.wiki}/pages`, [I.page, I.childPage]], ['the forum thread', 'member_01', `/api/forum/${R.forum}/threads`, [I.thread]], ['the answers', 'member_01', `/api/forum/${R.forum}/threads/${I.thread}/posts`, I.posts.slice(0, 2)],
		['the cards', 'member_01', `/api/projects/${R.project}/tasks`, I.cards], ['the assistant runs', 'member_01', `/api/projects/${R.project}/runs`, I.runs], ['the worker', 'owner', `/api/projects/${R.project}/workers`, [I.worker]],
		['the gallery', 'member_01', `/api/gallery/${R.gallery}/works`, I.works.slice(0, 3)], ['the album items', 'member_01', `/api/albums/${I.albums[0]}/items`, [I.items[0], I.items[1], I.items[3]]], ['the private album', 'member_03', `/api/albums/${I.privateAlbum}/items`, ['art_3']],
		['the board', 'member_01', `/api/whiteboard/boards/${R.board}/document`, ['a made-up box']], ['the document', 'member_02', '/api/workspace/artifacts', [I.document]], ['the incident', 'member_01', `/api/incidents/${R.incidents}`, [I.incident]],
		['the note', 'member_01', `/api/conversation-notes/${R.dm_readable}`, ['made-up apples']], ['the friends', 'member_01', '/api/friends', [P.member_02.id, P.member_04.id]], ['the ban', 'owner', '/api/server-center/bans', [P.member_08.id]],
		['the report', 'moderator', '/api/server-center/reports', [I.report]], ['the invites', 'owner', '/api/invites', [I.invite]], ['the AI invite', 'owner', '/api/ai-connections/server', [I.server_ai]], ['the project AI', 'owner', `/api/ai-connections/project/${R.project}`, [I.project_ai]],
		['the bot log', 'owner', `/api/bot/audit?botUserId=${P.bot_news.id}&limit=200`, [R.lobby]], ['the field walk', 'member_01', '/api/field/sessions', [I.field]], ['the push choices', 'member_01', '/api/push/channels', [R.news]], ['the games', 'member_01', '/api/games/me', ['Made-up Game']],
		['the profile', 'member_02', 'live', ['made-up tomatoes']], ['the layout', 'member_01', '/api/user/layout', ['compact']], ['the community roles', 'owner', '/api/server-center/community-roles', ['community-gardeners']], ['the gates', 'owner', '/api/server-center/channel-gates', [R.mods_only]]
	]) for (const word of words) has(`${what} (${word}) at ${door}`, body(who, door).includes(String(word)));
	const states = Object.values(world.files).map(file => file.closed);
	for (const [key, file] of Object.entries(world.files)) has(`file ${key} is ${file.closed ? 'open' : 'not there'}`, (seen.member_01[`file ${key}`].status === 200) === !file.closed);
	has('files of both kinds', states.includes(true) && states.length > 8);
	if (world.settings) for (const key of world.changed) has(`the setting ${key}`, seen.owner[`/api/admin/policies/${key}`]?.status === 200);
	return missing;
}
