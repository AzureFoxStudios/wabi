// Every row the database holds, read from a STOPPED copy. The doors show at
// most the last 100 messages of a community room, so a loss further back can
// only be seen here.
//
// Two kinds of data folder: one SQLite file (`wabi.sqlite3`), and the one of the
// versions before it, which kept a log with two files beside it. The same row
// has the same name and the same fingerprint in both.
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
const WAYS_TO_FIND = ['messages_by_channel', 'messages_by_author', 'messages_by_channel_time', 'message_by_id_v1', 'events'];

/** `table key` -> fingerprint of the row. */
export async function storedRows(home) {
	const rows = new Map(), database = new DatabaseSync(databaseOf(home), { readOnly: true }), withColumns = [];
	const add = (table, key, value) => rows.set(`${table} ${Buffer.from(key).toString('latin1').replace(/[^\x20-\x7e]+/g, '~')} ${print(key)}`, print(value));
	for (const { name } of database.prepare("select name from sqlite_master where type = 'table'").all()) if (!NOTES.includes(name)) {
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
	for (const [table, entries] of snapshot.indexes) if (!WAYS_TO_FIND.includes(table) && !withColumns.includes(table)) for (const { key, value } of entries) {
		if (typeof key !== 'string' || typeof value !== 'string') throw new Error(`snapshot.json has a form this file does not know (${table}); teach it before trusting the comparison`);
		add(table, Buffer.from(key, 'hex'), Buffer.from(value, 'hex'));
	}
	return rows;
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
	const database = new DatabaseSync(databaseOf(home), { readOnly: true });
	const find = database.prepare('select record from messages where message_id = ?');
	const lost = messages.filter(({ id, text }) => { const row = find.get(id); return !row || !Buffer.from(row.record).includes(Buffer.from(text)); });
	database.close();
	return lost;
}

/** A message as the versions with a log stored it (`projections/messages.rs`, layouts 1 and 2 of `MESG`). */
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
export function deletedSince(home, moment) {
	const database = new DatabaseSync(databaseOf(home), { readOnly: true }), ids = [];
	for (const { record } of database.prepare('select record from messages').iterate()) {
		const { id, deleted, edited } = decodeMessage(Buffer.from(record));
		if (deleted && edited !== null && edited >= BigInt(moment) * 1000n) ids.push(id);
	}
	database.close();
	return ids;
}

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
