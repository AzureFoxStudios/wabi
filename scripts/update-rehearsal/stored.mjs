// Every row the database holds, read from a STOPPED copy. The doors show at
// most the last 100 messages of a community room, so a loss further back can
// only be seen here.
import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { fingerprints } from './server.mjs';
process.removeAllListeners('warning');
const { DatabaseSync } = await import('node:sqlite');

const print = value => createHash('sha256').update(value).digest('base64url').slice(0, 16);

/** `table key` -> fingerprint of the row, for the message store and for the snapshot. */
export async function storedRows(home, dataDir = `${home}/data`) {
	const rows = new Map(), folder = `${dataDir}/wabidb/projections`;
	const database = new DatabaseSync(`${folder}/read-model.sqlite3`, { readOnly: true });
	for (const { name } of database.prepare("select name from sqlite_master where type = 'table' and name not in ('read_model_meta', 'applied_commit_seq')").all()) {
		for (const { key, record } of database.prepare(`select key, record from "${name}"`).iterate()) rows.set(`${name} ${Buffer.from(key).toString('latin1').replace(/[^\x20-\x7e]+/g, '~')} ${print(key)}`, print(record));
	}
	database.close();
	const snapshot = JSON.parse(await readFile(`${folder}/snapshot.json`, 'utf8'));
	for (const [index, entries] of snapshot.indexes) for (const { key, value } of entries) {
		if (typeof key !== 'string' || typeof value !== 'string') throw new Error(`snapshot.json has a form this file does not know (index ${index}); teach it before trusting the comparison`);
		rows.set(`${index} ${Buffer.from(key, 'hex').toString('latin1').replace(/[^\x20-\x7e]+/g, '~')} ${print(key)}`, print(value));
	}
	return rows;
}

/** What is gone, changed or new between two copies, counted by table, with a few examples. */
export function storedDifferences(before, after) {
	const tables = {};
	const note = (row, how) => { const table = (tables[row.split(' ')[0]] ??= { gone: [], changed: [], added: [] }); table[how].push(row); };
	for (const [row, value] of before) { if (!after.has(row)) note(row, 'gone'); else if (after.get(row) !== value) note(row, 'changed'); }
	for (const row of after.keys()) if (!before.has(row)) note(row, 'added');
	return tables;
}

/** Everything beside the database, from two stopped copies: uploads byte by byte, side files value by value. */
export async function filesDifferences(before, after) {
	const found = [];
	for (const folder of ['uploads', 'data/blobs']) {
		const [was, now] = [await fingerprints(`${before}/${folder}`), await fingerprints(`${after}/${folder}`)];
		for (const [name, print_] of Object.entries(was)) if (now[name] !== print_) found.push(`${folder}/${name} ${now[name] ? 'has other bytes' : 'is gone'}`);
	}
	const names = (await readdir(`${before}/data`)).filter(name => /\.(jsonl?|txt)$|^jwt_secret$/.test(name));
	for (const name of names) {
		const [was, now] = await Promise.all([before, after].map(home => readFile(`${home}/data/${name}`, 'utf8').catch(() => undefined)));
		if (now === undefined) found.push(`${name} is gone`);
		else if (!name.endsWith('.json')) { if (!now.startsWith(was)) found.push(`${name} lost or changed a line`); }
		else walk(name, JSON.parse(was), JSON.parse(now), found);
	}
	if (await readFile(`${before}/data/wabidb/root_key`, 'utf8').catch(() => '') !== await readFile(`${after}/data/wabidb/root_key`, 'utf8').catch(() => '')) found.push('the root key is another one');
	return found;
}
/** What the older file said must still be said; more may be added. */
function walk(path, was, now, found) {
	if (was && now && typeof was === 'object' && typeof now === 'object') { for (const key of Object.keys(was)) walk(`${path} > ${key}`, was[key], now[key], found); return; }
	if (was !== now) found.push(`${path}: ${JSON.stringify(was)?.slice(0, 80)} -> ${JSON.stringify(now)?.slice(0, 80) ?? 'gone'}`);
}
