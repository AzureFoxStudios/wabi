// Every row the database holds, read from a STOPPED copy. The doors show at
// most the last 100 messages of a community room, so a loss further back can
// only be seen here.
import { createHash } from 'node:crypto';
import { readFile, readdir, rm, stat } from 'node:fs/promises';
import { copyHome, fingerprints, start, stop, throwAway } from './server.mjs';
process.removeAllListeners('warning');
const { DatabaseSync } = await import('node:sqlite');

const print = value => createHash('sha256').update(value).digest('base64url').slice(0, 16);

/** `table key` -> fingerprint of the row, for the message store and for the snapshot. */
export async function storedRows(home) {
	const rows = new Map(), folder = `${home}/data/wabidb/projections`;
	const database = new DatabaseSync(`${folder}/read-model.sqlite3`, { readOnly: true });
	for (const { name } of database.prepare("select name from sqlite_master where type = 'table' and name not in ('read_model_meta', 'applied_commit_seq')").all()) {
		for (const row of database.prepare(`select * from "${name}"`).iterate()) {
			// Every column: the server searches by some of them, so a wrong one is a loss too.
			const all = Object.entries(row).map(([column, value]) => `${column}=${value instanceof Uint8Array ? print(value) : value}`).join('|');
			rows.set(`${name} ${Buffer.from(row.key).toString('latin1').replace(/[^\x20-\x7e]+/g, '~')} ${print(row.key)}`, print(all));
		}
	}
	database.close();
	const snapshot = JSON.parse(await readFile(`${folder}/snapshot.json`, 'utf8'));
	for (const [index, entries] of snapshot.indexes) for (const { key, value } of entries) {
		if (typeof key !== 'string' || typeof value !== 'string') throw new Error(`snapshot.json has a form this file does not know (index ${index}); teach it before trusting the comparison`);
		rows.set(`${index} ${Buffer.from(key, 'hex').toString('latin1').replace(/[^\x20-\x7e]+/g, '~')} ${print(key)}`, print(value));
	}
	return rows;
}

/**
 * Lets a program write its whole snapshot anew. It does that at a stop only when
 * nobody is connected; after any other stop the file is an older one, and
 * comparing it would compare the past with itself.
 */
export async function settle(program, home) {
	const file = `${home}/data/wabidb/projections/snapshot.json`;
	const before = await readFile(file, 'utf8').catch(() => '');
	await stop(await start(program, home));
	const height = text => Number(/^\{"watermark":(\d+)/.exec(text)?.[1] ?? -1);
	const after = await readFile(file, 'utf8');
	const database = new DatabaseSync(`${home}/data/wabidb/projections/read-model.sqlite3`, { readOnly: true });
	const { seq } = database.prepare('select max(seq) as seq from applied_commit_seq').get();
	database.close();
	if (height(after) < height(before) || height(after) !== seq) throw new Error(`the snapshot of ${home} stands at ${height(after)}, the messages at ${seq}: it was not written at the stop`);
}
/** Every row as this program itself writes it, from a copy that nobody was connected to. */
export async function rowsWrittenBy(program, home) {
	const copy = await copyHome(home, `${home}-rows`);
	await settle(program, copy);
	const rows = await storedRows(copy);
	await throwAway(copy);
	return rows;
}

/** Every row as NEW builds it again from the log alone: what a damaged log would no longer give back. */
export async function rowsFromTheLog(program, home) {
	const copy = await copyHome(home, `${home}-from-log`), folder = `${copy}/data/wabidb/projections`;
	for (const name of await readdir(folder)) await rm(`${folder}/${name}`);
	await settle(program, copy);
	const rows = await storedRows(copy);
	await throwAway(copy);
	return rows;
}

/** Of these messages, those that a STOPPED copy does not hold with the text they were sent with. */
export function notStored(home, messages) {
	const database = new DatabaseSync(`${home}/data/wabidb/projections/read-model.sqlite3`, { readOnly: true });
	const find = database.prepare('select record from messages where message_id = ?');
	const lost = messages.filter(({ id, text }) => { const row = find.get(id); return !row || !Buffer.from(row.record).includes(Buffer.from(text)); });
	database.close();
	return lost;
}

/** What is gone, changed or new between two copies, counted by table, with a few examples. */
export function storedDifferences(before, after) {
	const tables = {};
	const note = (row, how) => { const table = (tables[row.split(' ')[0]] ??= { gone: [], changed: [], added: [] }); table[how].push(row); };
	for (const [row, value] of before) { if (!after.has(row)) note(row, 'gone'); else if (after.get(row) !== value) note(row, 'changed'); }
	for (const row of after.keys()) if (!before.has(row)) note(row, 'added');
	return tables;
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
		else walk(name, JSON.parse(was), JSON.parse(now), found);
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
