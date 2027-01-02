// Every row the database holds, read from a STOPPED copy. The doors show at
// most the last 100 messages of a community room, so a loss further back can
// only be seen here.
//
// Two kinds of data folder: one SQLite file (`wabi.sqlite3`), and the one of the
// versions before it, which kept a log with two files beside it. The same row
// has the same name and the same fingerprint in both, and so has a message,
// whichever form it is stored in, and what was in files beside the database
// before it came into it: how long a room keeps its messages, who deleted which
// private chat, what the server knows about encryption.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { copyHome, fingerprints, serverSettings, start, stop, throwAway } from './server.mjs';
process.removeAllListeners('warning');
const { DatabaseSync } = await import('node:sqlite');

const print = value => createHash('sha256').update(value).digest('base64url').slice(0, 16);
const engine = home => `${home}/data/wabidb`;
/** Whether everything is in one file. Without it there is a log. */
export const inOneFile = home => existsSync(`${engine(home)}/wabi.sqlite3`);
const databaseOf = home => inOneFile(home) ? `${engine(home)}/wabi.sqlite3` : `${engine(home)}/projections/read-model.sqlite3`;
const snapshotOf = home => `${engine(home)}/projections/snapshot.json`;
/** What the server notes about the file itself, and what a version with a log kept only to find messages by. */
const NOTES = ['about', 'read_model_meta', 'applied_commit_seq'];
const TABLES_OF_MESSAGES = ['messages', 'message_versions', 'message_rooms', 'deleted_messages'];
const KEEP_TIMES = 'keep_times', SERVER_NOTES = 'server_notes';
/** The files whose content came into the database. An older version reads them from `data/`. */
export const MOVED_FILES = ['channel_retention.json', 'conversation_hidden.json', 'e2ee_state.json'];
/** The lists in SERVER_NOTES, and where they were. */
const OLD_LISTS = {
	deleted_chats: ['conversation_hidden.json', file => file.channels],
	encryption_devices: ['e2ee_state.json', file => Object.groupBy(file.devices ?? [], device => device.userId)],
	encrypted_rooms: ['e2ee_state.json', file => file.rooms],
	new_room_modes: ['e2ee_state.json', file => file.newRoomPolicies],
	album_agreements: ['e2ee_state.json', file => file.albumAgreements]
};
const WAYS_TO_FIND = ['messages_by_channel', 'messages_by_author', 'messages_by_channel_time', 'message_by_id_v1', 'events'];

/** `table key` -> fingerprint of the row. */
export async function storedRows(home) {
	const rows = new Map(), database = new DatabaseSync(databaseOf(home), { readOnly: true }), withColumns = [];
	const add = (table, key, value) => rows.set(`${table} ${Buffer.from(key).toString('latin1').replace(/[^\x20-\x7e]+/g, '~')} ${print(key)}`, print(value));
	// Each with the one before it in its room, so that another order is another row.
	for (const { room, id, ...message } of messagesIn(database)) add('messages', Buffer.from(`${room}\n${id}`), JSON.stringify(message));
	for (const [room, row] of await keepTimes(home, database)) add(KEEP_TIMES, room, JSON.stringify(row));
	for (const [key, document] of await serverNotes(home, database)) add(SERVER_NOTES, key, JSON.stringify(document));
	for (const { name } of database.prepare("select name from sqlite_master where type = 'table'").all()) if (![...NOTES, ...TABLES_OF_MESSAGES, KEEP_TIMES, SERVER_NOTES].includes(name)) {
		withColumns.push(name);
		for (const row of database.prepare(`select * from "${name}"`).iterate()) {
			if (Object.keys(row).join() === 'k,v') add(name, row.k, row.v);
			// Every column: the server searches by some of them, so a wrong one is a loss too.
			else add(name, row.key ?? JSON.stringify(row), Object.entries(row).map(([column, value]) => `${column}=${value instanceof Uint8Array ? print(value) : value}`).join('|'));
		}
	}
	database.close();
	if (inOneFile(home)) return rows;
	const snapshot = JSON.parse(await readFile(snapshotOf(home), 'utf8'));
	// A server that is older than the database beside its log may still have the rooms of that day in here. Nobody reads them.
	for (const [table, entries] of snapshot.indexes) if (![...WAYS_TO_FIND, ...TABLES_OF_MESSAGES, ...withColumns].includes(table)) for (const { key, value } of entries) {
		if (typeof key !== 'string' || typeof value !== 'string') throw new Error(`snapshot.json has a form this file does not know (${table}); teach it before trusting the comparison`);
		add(table, Buffer.from(key, 'hex'), Buffer.from(value, 'hex'));
	}
	return rows;
}

/** Room -> every time it had, `[from, label]`, and the voice room that it follows. */
async function keepTimes(home, database) {
	const canonical = label => ['never', 'off'].includes(label.trim().toLowerCase()) ? 'forever' : label.trim().toLowerCase();
	const row = ({ times = [], follows = null }) => ({ times: times.map(({ fromMicros, label }) => [fromMicros, canonical(label)]), follows });
	const table = database.prepare('select 1 from sqlite_master where name = ?').get(KEEP_TIMES);
	const rows = new Map((table ? database.prepare(`select k, v from ${KEEP_TIMES}`).all() : []).map(({ k, v }) => [Buffer.from(k).toString(), JSON.parse(Buffer.from(v))]));
	// The row without a room says that they are here.
	if (rows.delete('')) return new Map([...rows].map(([room, value]) => [room, row(value)]));
	const { channels = {}, epochs = {}, follows = {} } = JSON.parse(await readFile(`${home}/data/channel_retention.json`, 'utf8').catch(() => '{}'));
	return new Map([...new Set([...Object.keys(channels), ...Object.keys(follows)])].map(room => [room, row({ times: epochs[room] ?? (channels[room] ? [{ fromMicros: 0, label: channels[room] }] : []), follows: follows[room] })]));
}
/** `list key` -> document, with its fields in order and without the empty ones, which older versions did not write. */
async function serverNotes(home, database) {
	const inOrder = value => {
		if (Array.isArray(value)) return value.map(inOrder);
		if (!value || typeof value !== 'object') return value;
		return Object.fromEntries(Object.entries(value).filter(([, part]) => part !== null && !(Array.isArray(part) && !part.length)).sort(([one], [other]) => one < other ? -1 : 1).map(([key, part]) => [key, inOrder(part)]));
	};
	const found = new Map(), table = database.prepare('select 1 from sqlite_master where name = ?').get(SERVER_NOTES);
	const rows = new Map((table ? database.prepare(`select k, v from ${SERVER_NOTES}`).all() : []).map(({ k, v }) => [Buffer.from(k).toString(), JSON.parse(Buffer.from(v))]));
	for (const [list, [name, of]] of Object.entries(OLD_LISTS)) {
		// The row without a key says that the list is here.
		const documents = rows.delete(`${list}\0`)
			? [...rows].filter(([key]) => key.startsWith(`${list}\0`)).map(([key, document]) => [key.slice(list.length + 1), document])
			: Object.entries(of(JSON.parse(await readFile(`${home}/data/${name}`, 'utf8').catch(() => '{}'))) ?? {});
		for (const [key, document] of documents) found.set(`${list} ${key}`, inOrder(document));
	}
	return found;
}
/** Whether what this file of an older version said is in the database of a STOPPED copy. A file that lies there as well is from before that. */
function cameIntoTheDatabase(home, name) {
	const database = new DatabaseSync(databaseOf(home), { readOnly: true });
	const [table, marks] = name === 'channel_retention.json' ? [KEEP_TIMES, ['']] : [SERVER_NOTES, Object.keys(OLD_LISTS).filter(list => OLD_LISTS[list][0] === name).map(list => `${list}\0`)];
	const here = database.prepare('select 1 from sqlite_master where name = ?').get(table) && marks.every(mark => database.prepare(`select 1 from ${table} where k = ?`).get(Buffer.from(mark)));
	database.close();
	return !!here;
}
/** The files that the server remembers to have had, without those whose content came into the database, and without what it notes about that. */
export async function rememberedFiles(home) {
	const { seen, moved: _moved, read: _read, just_made: _justMade, ...others } = JSON.parse(await readFile(`${home}/data/seen_files.json`, 'utf8').catch(() => '{}'));
	return JSON.stringify([(seen ?? []).filter(name => !MOVED_FILES.includes(name)).sort(), others]);
}
/** The ids of the messages in a STOPPED copy whose end is not the one that the times of their room give them. */
export async function wrongEnds(home) {
	const database = new DatabaseSync(databaseOf(home), { readOnly: true }), wrong = [];
	// A version that does not write down the end was the last one that had this folder.
	if (!database.prepare("select 1 from sqlite_master where name = 'message_rooms'").get()) { database.close(); return wrong; }
	const UNITS = { ms: 1n, s: 1000n, m: 60_000n, h: 3_600_000n, d: 86_400_000n };
	const times = await keepTimes(home, database), listed = new Set(database.prepare('select key from channels').all().map(({ key }) => Buffer.from(key).toString()));
	const messages = database.prepare('select messages.id, message_rooms.id as room, created, expires from messages join message_rooms on no = n >> 34');
	messages.setReadBigInts(true);
	// Nobody can say how long a room kept its messages that is gone.
	for (const { id, room, created, expires } of messages.iterate()) if (times.has(room) || listed.has(room)) {
		const label = times.get(room)?.times.findLast(([from]) => BigInt(from) <= created)?.[1] ?? '24h';
		const [, number, unit] = /^(\d+)([a-z]+)$/.exec(label) ?? [];
		if (unit && !UNITS[unit]) throw new Error(`a time this file does not know (${label}); teach it before trusting the comparison`);
		if (expires !== (unit ? created + BigInt(number) * UNITS[unit] * 1000n : null)) wrong.push(typeof id === 'string' ? id : `msg_${Buffer.from(id).toString('hex')}`);
	}
	database.close();
	return wrong;
}

/**
 * Starts and stops a program once. A version with a log writes its whole snapshot
 * anew only when nobody is connected at a stop; after any other stop the file is
 * an older one, and comparing it would compare the past with itself.
 */
export async function settle(program, home, options) {
	const height = async () => Number(/"watermark":(\d+)/.exec(await readFile(snapshotOf(home), 'utf8').catch(() => ''))?.[1] ?? -1);
	const before = await height();
	await stop(await start(program, home, options));
	if (inOneFile(home)) return;
	const after = await height(), database = new DatabaseSync(databaseOf(home), { readOnly: true });
	const { seq } = database.prepare('select max(seq) as seq from applied_commit_seq').get();
	database.close();
	if (after < before || after !== seq) throw new Error(`the snapshot of ${home} stands at ${after}, the messages at ${seq}: it was not written at the stop`);
}
/** Changes the entries of one table, `{ key, value }` in hex, as an update that forgot a record would. */
export async function changeRows(home, table, change) {
	if (!inOneFile(home)) {
		const snapshot = JSON.parse(await readFile(snapshotOf(home), 'utf8'));
		change(snapshot.indexes.find(([name]) => name === table)[1]);
		await writeFile(snapshotOf(home), JSON.stringify(snapshot));
		return;
	}
	const database = new DatabaseSync(databaseOf(home)), entries = await rowsOf(home, table);
	change(entries);
	database.exec(`begin; delete from "${table}"`);
	const insert = database.prepare(`insert into "${table}" (k, v) values (?, ?)`);
	for (const { key, value } of entries) insert.run(Buffer.from(key, 'hex'), Buffer.from(value, 'hex'));
	database.exec('commit');
	database.close();
}
/** The entries of one table, `{ key, value }` in hex. */
export async function rowsOf(home, table) {
	if (!inOneFile(home)) return JSON.parse(await readFile(snapshotOf(home), 'utf8')).indexes.find(([name]) => name === table)[1];
	const database = new DatabaseSync(databaseOf(home), { readOnly: true });
	const entries = database.prepare(`select k, v from "${table}" order by k`).all().map(({ k, v }) => ({ key: Buffer.from(k).toString('hex'), value: Buffer.from(v).toString('hex') }));
	database.close();
	return entries;
}
/**
 * Does damage to one message: `id`, or the first one of `room`. Without `author` and `text` it goes. The
 * versions with a log have a message twice; without `bothRows` only the row that is found by its id is touched.
 */
export function changeMessage(home, { id, room, bothRows }, { author, text } = {}) {
	const database = new DatabaseSync(databaseOf(home), { readOnly: true });
	const today = database.prepare("select 1 from sqlite_master where name = 'message_rooms'").get();
	database.close();
	const stored = /^msg_[0-9a-f]{32}$/.test(id) ? Buffer.from(id.slice(4), 'hex') : id;
	// Of a room the first message, or the first one that has the text which is changed.
	const has = id || !text ? '' : ` and instr(${today ? 'body, ?' : 'hex(record), hex(?)'})`, value = [id ? (today ? stored : id) : room, ...(has ? [text[0]] : [])];
	const which = today
		? id ? 'id = ?' : `n = (select min(n) from messages join message_rooms on no = n >> 34 where message_rooms.id = ?${has})`
		: id ? 'message_id = ?' : `key = (select min(key) from messages where channel_id = ?${has})`;
	for (const table of bothRows && !today ? ['messages', 'message_versions'] : ['messages']) {
		if (author) changeDatabase(home, `update ${table} set ${today ? 'author' : 'author_user_id'} = ? where ${which}`, author, ...value);
		else if (text && today) changeDatabase(home, `update ${table} set body = replace(body, ?, ?) where ${which}`, ...text, ...value);
		else if (text) changeDatabase(home, `update ${table} set record = unhex(replace(hex(record), hex(?), hex(?))) where ${which}`, ...text, ...value);
		else changeDatabase(home, `delete from ${table} where ${which}`, ...value);
	}
}
/** Runs one statement on the messages, rooms or members. */
export function changeDatabase(home, statement, ...values) {
	const database = new DatabaseSync(databaseOf(home));
	const { changes } = database.prepare(statement).run(...values);
	database.close();
	if (!changes) throw new Error('nothing was spoiled');
}

/** Every row as this program itself writes it, from a copy that nobody was connected to. */
export async function rowsWrittenBy(program, home) {
	const copy = await copyHome(home, `${home}-rows`);
	if (!inOneFile(copy)) await settle(program, copy);
	const rows = await storedRows(copy);
	await throwAway(copy);
	return rows;
}

/** Every row as NEW reads it from the log alone, without the files beside it, in the folder of a version that had a log. */
export async function rowsFromTheLog(program, home) {
	const copy = await copyHome(home, `${home}-from-log`);
	for (const name of await readdir(`${engine(copy)}/projections`)) await rm(`${engine(copy)}/projections/${name}`);
	await settle(program, copy);
	const rows = await storedRows(copy);
	await throwAway(copy);
	return rows;
}

/**
 * The way back that keeps everything (docs/deployment/BACKUP_AND_RECOVERY.md,
 * "The move into one database"): the newer version writes the files of the one
 * before it, and what it prints is then done. Returns how many moves that takes.
 * `most`: somebody stops after so many of them.
 */
export async function goBackToTheLog(program, home, most = Infinity) {
	const written = `${home}/older-files`, aside = `${home}/set-aside`;
	const { status, stdout, stderr } = spawnSync(program, ['--data-dir', `${home}/data`, '--write-older-files', written], { cwd: home, env: serverSettings(home), encoding: 'utf8' });
	assert.equal(status, 0, `the older files are not written: ${stderr}`);
	assert.match(stdout, /Written and compared, up to change \d+/);
	await mkdir(aside);
	// The printed steps, in their order.
	const inside = `${engine(home)}/older-files`;
	const away = (await readdir(engine(home))).filter(name => /^(wabi\.sqlite3.*|projections|before-sqlite)$/.test(name));
	const moves = [
		[written, inside],
		...away.map(name => [`${engine(home)}/${name}`, `${aside}/${name}`]),
		...(await readdir(written)).filter(name => MOVED_FILES.includes(name)).map(name => [`${inside}/${name}`, `${home}/data/${name}`]),
		...['projections', 'storage-manifest.json'].map(name => [`${inside}/${name}`, `${engine(home)}/${name}`])
	];
	for (const [from, to] of moves.slice(0, most)) await rename(from, to);
	if (most >= moves.length) await rmdir(inside);
	return moves.length;
}

/** The ids of all rooms, and of everybody who is in one, those with the most rooms first, from a STOPPED copy. */
export function roomsAndPeople(home) {
	const database = new DatabaseSync(databaseOf(home), { readOnly: true });
	const rooms = database.prepare('select key from channels').all().map(({ key }) => Buffer.from(key).toString());
	const people = database.prepare('select user_id as id from channel_members group by user_id order by count(*) desc').all().map(({ id }) => id);
	database.close();
	return { rooms, people };
}

/** Of these messages, those that a STOPPED copy does not hold with the text they were sent with. */
export function notStored(home, messages) {
	const there = new Map(messagesOf(home).map(({ id, text }) => [id, text]));
	return messages.filter(({ id, text }) => !there.get(id)?.includes(text));
}

/** Every message of a STOPPED copy, room by room in the order of its pages. */
export function messagesOf(home) {
	const database = new DatabaseSync(databaseOf(home), { readOnly: true }), found = [...messagesIn(database)];
	database.close();
	return found;
}
function* messagesIn(database) {
	const rows = statement => { const prepared = database.prepare(statement); prepared.setReadBigInts(true); return prepared.iterate(); };
	const today = database.prepare("select 1 from sqlite_master where name = 'message_rooms'").get();
	const rooms = today && new Map([...rows('select no, id from message_rooms')].map(({ no, id }) => [no, id]));
	const found = rooms ? rows(`select n, id, author, created, edited, flags, body, rest, null as at from messages
		union all select n, id, author, created, null, 0, null, null, at from deleted_messages order by n`)
		: rows(`select record from messages left join (select channel_id, message_id, min(key) as place from message_versions group by channel_id, message_id) using (channel_id, message_id) order by place`);
	const last = new Map();
	for (const row of found) {
		const message = rooms ? messageOfToday(row, rooms) : messageOfBefore(decodeMessage(Buffer.from(row.record)));
		yield { ...message, after: last.get(message.room) ?? null };
		last.set(message.room, message.id);
	}
}
/** What stays of a deleted message is who wrote it and when, and when it was deleted. */
const kept = ({ room, id, author, created, deleted, ...rest }) => ({ room, id, author: String(author), created: String(created), ...deleted === undefined ? rest : { deleted: String(deleted) } });
/** `core/crates/wabidb/src/store/messages.rs`: the number of the room is in the number of the row. */
function messageOfToday({ n, id, author, created, edited, flags, body, rest, at }, rooms) {
	const { files = [], reply_to = null, gif = null, emoji = null, emoji_name = null, entities = null, device = '', ...unknown } = JSON.parse(rest ?? '{}');
	if (Object.keys(unknown).length) throw new Error(`a message has something this file does not know (${Object.keys(unknown)}); teach it before trusting the comparison`);
	return kept({
		room: rooms.get(n >> 34n), id: typeof id === 'string' ? id : `msg_${Buffer.from(id).toString('hex')}`, author, created, ...at !== null && { deleted: at },
		device, text: body, edited: edited === null ? null : String(edited), spoiler: Boolean(flags & 1n), pinned: Boolean(flags & 2n),
		files: files.map(({ file_url, file_name, file_size }) => [file_url, file_name, file_size]), answers: reply_to, gif, emoji, emojiName: emoji_name, marked: entities
	});
}
const messageOfBefore = ({ room, id, author, created, device, text, edited, deleted, spoiler, files, pinned = false, answers = null, gif = null, emoji = null, emojiName = null, marked = null }) => kept({
	room, id, author, created, ...deleted && { deleted: edited ?? created }, device, text, edited: edited === null ? null : String(edited), spoiler, pinned,
	files: files.map(({ url, name, size }) => [url, name, Number(size)]), answers, gif, emoji, emojiName, marked
});

/** The record of a message in the versions with a log and in layout 1 of the one file (`import/old_messages.rs`, versions 1 and 2 of `MESG`). */
export function decodeMessage(bytes) {
	const marked = bytes.subarray(0, 10).every(byte => byte === 0xff), version = marked ? bytes[14] : 1;
	if (marked && bytes.toString('latin1', 10, 14) !== 'MESG' || ![1, 2].includes(version)) throw new Error('a message in a form this file does not know; teach it before trusting the comparison');
	let at = marked ? 15 : 0;
	const number = () => { for (let value = 0n, shift = 0n; ; shift += 7n) { const byte = BigInt(bytes[at++]); value |= (byte & 127n) << shift; if (byte < 128n) return value; } };
	const signed = () => { const value = number(); return value & 1n ? -(value >> 1n) - 1n : value >> 1n; };
	const text = () => { const length = Number(number()); at += length; return bytes.toString('utf8', at - length, at); };
	const flag = () => bytes[at++] === 1, maybe = read => flag() ? read() : null, list = read => Array.from({ length: Number(number()) }, read);
	return {
		id: text(), room: text(), author: number(), device: text(), created: signed(), text: text(), repeat: maybe(text), before: list(() => [signed(), text()]), edited: maybe(signed), deleted: flag(), spoiler: flag(),
		files: list(() => ({ url: text(), name: text(), size: number() })),
		...version === 2 && { pinned: flag(), answers: maybe(text), gif: maybe(text), emoji: maybe(text), emojiName: maybe(text), marked: maybe(text) }
	};
}
/** The ids of the messages that a STOPPED copy deleted since `moment` (milliseconds since 1970). */
export const deletedSince = (home, moment) => messagesOf(home).filter(({ deleted }) => deleted !== undefined && BigInt(deleted) >= BigInt(moment) * 1000n).map(({ id }) => id);

/** What is gone, changed or new between two copies, counted by table, with a few examples. */
export function storedDifferences(before, after) {
	const tables = {};
	const note = (row, how) => { const table = (tables[row.split(' ')[0]] ??= { gone: [], changed: [], added: [] }); table[how].push(row); };
	for (const [row, value] of before) { if (!after.has(row)) note(row, 'gone'); else if (after.get(row) !== value) note(row, 'changed'); }
	for (const row of after.keys()) if (!before.has(row)) note(row, 'added');
	return tables;
}

/**
 * What a side file says. In the register of uploads a start notes when each file was
 * last written to, to read only new ones, and the names of the closed ones stand there
 * in any order. Neither says anything about what is stored.
 */
const values = text => JSON.parse(text, (key, value) => key === 'unchangedSince' ? undefined : key === 'revoked' && Array.isArray(value) ? value.sort() : value);
/** The fingerprint of that register, whatever the order it is written in. */
export async function registerOfUploads(home) {
	const { files, revoked } = values(await readFile(`${home}/data/upload_registry.json`, 'utf8'));
	return print(JSON.stringify([Object.entries(files).sort(([one], [two]) => one < two ? -1 : 1), revoked]));
}

/** Everything beside the database, from two stopped copies: uploads byte by byte, side files value by value, what is gone and what is new. */
export async function filesDifferences(before, after) {
	const found = [];
	for (const folder of ['uploads', 'data/blobs']) {
		const [was, now] = [await fingerprints(`${before}/${folder}`), await fingerprints(`${after}/${folder}`)];
		for (const name of new Set([...Object.keys(was), ...Object.keys(now)])) if (now[name] !== was[name]) found.push(`${folder}/${name} ${!now[name] ? 'is gone' : was[name] ? 'has other bytes' : 'is new'}`);
	}
	const sideFiles = async home => (await readdir(`${home}/data`)).filter(name => /\.(jsonl?|txt)$|^jwt_secret$/.test(name));
	const read = (home, name) => readFile(`${home}/data/${name}`, 'utf8').catch(() => undefined);
	for (const name of new Set([...await sideFiles(before), ...await sideFiles(after), 'wabidb/root_key'])) {
		if (name === 'seen_files.json') {
			if (await rememberedFiles(before) !== await rememberedFiles(after)) found.push(`${name} names other files`);
			continue;
		}
		// Its rows are compared one by one, wherever they are (see storedRows).
		if (MOVED_FILES.includes(name) && [before, after].some(home => cameIntoTheDatabase(home, name))) continue;
		const [was, now] = [await read(before, name), await read(after, name)];
		if (now === undefined || was === undefined) { if (now !== was) found.push(`${name} is ${now === undefined ? 'gone' : 'new'}`); }
		else if (!name.endsWith('.json')) { if (now !== was) found.push(`${name} ${now.startsWith(was) ? 'has more lines' : 'lost or changed a line'}`); }
		else walk(name, values(was), values(now), found);
		const mode = home => stat(`${home}/data/${name}`).then(({ mode: bits }) => (bits & 0o777).toString(8), () => undefined);
		const [mine, theirs] = [await mode(before), await mode(after)];
		if (mine && theirs && mine !== theirs) found.push(`${name} may be read by others than before (${mine} -> ${theirs})`);
	}
	return found;
}
function walk(path, was, now, found) {
	if (was && now && typeof was === 'object' && typeof now === 'object') { for (const key of new Set([...Object.keys(was), ...Object.keys(now)])) walk(`${path} > ${key}`, was[key], now[key], found); return; }
	if (was !== now) found.push(`${path}: ${JSON.stringify(was)?.slice(0, 80) ?? 'nothing'} -> ${JSON.stringify(now)?.slice(0, 80) ?? 'gone'}`);
}
