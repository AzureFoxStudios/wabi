// An update tried on a COPY of a real data folder: the move, what the people of
// that server see before and after it, and the way back. It prints names of
// tables and doors, counts, sizes and times, and never a name or a text that
// somebody wrote. See README.md, "With your own data".
//
//   unshare -rn bash -c 'ip link set lo up && node scripts/update-rehearsal/own-data.mjs \
//     --old OLD_SERVER --new NEW_SERVER --data COPY_OF_THE_DATA_FOLDER'
//
// Optional: --check WABIDB_CLI (looks at the new file), --people 8 (how many accounts
// look), --without lore,uploads (folders left out of the copies), --work FOLDER,
// --report FILE.json, --keep-new (leaves the moved copy where it is).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { networkInterfaces } from 'node:os';
import { join, resolve } from 'node:path';
import { Person } from './client.mjs';
import { differences, grouped, named } from './compare.mjs';
import { argument, fingerprints, newSecret, open, start, stop, throwAway, touched, twoPrograms, workFolder } from './server.mjs';
import { deletedSince, goBackToTheLog, inOneFile, registerOfUploads, rememberedFiles, roomsAndPeople, settle, storedDifferences, storedRows, wrongEnds } from './stored.mjs';
import { POLICIES, look, reading } from './view.mjs';

const usage = 'Usage: node scripts/update-rehearsal/own-data.mjs --old OLD_SERVER --new NEW_SERVER --data COPY_OF_THE_DATA_FOLDER';
assert.deepEqual(Object.keys(networkInterfaces()).filter(name => name !== 'lo'), [],
	'Refused: a server with real data writes to real phones and services. Run this in a network of its own:\n  unshare -rn bash -c "ip link set lo up && node ..."\nThis machine still has these connections:');
const [older, newer] = await twoPrograms(usage);
assert.ok(argument('--data'), usage);
const given = resolve(argument('--data'));
// OLD is a version with a log, or one with the one file in a form from before.
const withALog = !existsSync(`${given}/wabidb/wabi.sqlite3`);
assert.ok(!withALog || existsSync(`${given}/wabidb/streams`), `${given} is not the data folder of a server`);
const left = (argument('--without') ?? '').split(',').filter(Boolean);
const root = await workFolder('wabi-own-data-');
const secret = newSecret();
const clock = performance.now(), began = Date.now();
const say = text => console.log(`[${((performance.now() - clock) / 1000).toFixed(0).padStart(4)} s] ${text}`);
const report = { starts: {}, rows: {}, pictures: {}, findings: [] };
const finding = text => { console.log(`    LOOK AT THIS: ${text}`); report.findings.push(text); };

/** The keys of the real server stay out, so nobody's sign-in works here and nothing signed here works there. */
async function copyOf(data, name) {
	const home = join(root, name);
	await mkdir(`${home}/data`, { recursive: true, mode: 0o700 });
	for (const entry of await readdir(data)) if (!left.includes(entry) && !entry.startsWith('jwt_secret')) {
		const { status, stderr } = spawnSync('cp', ['-a', '--reflink=auto', join(data, entry), `${home}/data/`], { encoding: 'utf8' });
		assert.equal(status, 0, stderr);
	}
	return home;
}
const settings = home => ({ env: { WABI_JWT_KEY: secret, WABI_UPLOADS_DIR: `${home}/data/uploads` } });
const megabytes = path => Number(spawnSync('du', ['-sk', path], { encoding: 'utf8' }).stdout.split('\t')[0]) / 1000;

/** Memory and processor time of a running server. */
async function measured({ child }) {
	const status = await readFile(`/proc/${child.pid}/status`, 'utf8'), kb = name => Number(new RegExp(`^${name}:\\s+(\\d+)`, 'm').exec(status)?.[1] ?? 0);
	const times = (await readFile(`/proc/${child.pid}/stat`, 'utf8')).split(') ')[1].split(' ');
	return { heap: kb('RssAnon') / 1000, all: kb('VmRSS') / 1000, highest: kb('VmHWM') / 1000, seconds: (Number(times[11]) + Number(times[12])) / 100 };
}
const round = value => Object.fromEntries(Object.entries(value).map(([key, number]) => [key, Math.round(number * 10) / 10]));

/** Starts a program on a copy, lets everybody look, stops it, and notes what that cost. */
async function visit(title, program, home, everybody) {
	const server = await start(program, home, settings(home));
	const ready = await measured(server);
	const seen = everybody && await everybody(server);
	const looked = await measured(server);
	const stopMs = Math.round(await stop(server));
	const line = report.starts[title] = { readyMs: Math.round(server.readyMs), ready: round(ready), looked: round(looked), stopMs, databaseMB: Math.round(megabytes(`${home}/data/wabidb`) * 10) / 10 };
	say(`${title}: ready after ${line.readyMs} ms with ${line.ready.seconds} s of processor time, ${line.ready.all} MB in memory (highest ${line.ready.highest}), ${line.looked.all} after everybody looked; stops in ${stopMs} ms; ${line.databaseMB} MB on disk`);
	return seen;
}

const signed = (id, name) => {
	const part = value => Buffer.from(JSON.stringify(value)).toString('base64url'), now = Math.floor(Date.now() / 1000);
	const text = `${part({ alg: 'HS256', typ: 'JWT' })}.${part({ sub: String(id), username: name, is_guest: false, iat: now, exp: now + 86_400, jti: `${randomUUID()}.${randomUUID()}`, stepup: false, token_type: 'access' })}`;
	return `${text}.${createHmac('sha256', secret).update(text).digest('base64url')}`;
};

/** The owner, one of each kind of staff, and the members in the most rooms. */
async function whoLooks(server, ids) {
	const all = [];
	for (const id of ids) {
		const person = Object.assign(new Person('unknown', server), { id, token: signed(id, 'unknown') });
		const { status, body } = await person.call('/api/user/me');
		if (status !== 200) continue;
		const me = body.user ?? body;
		all.push(Object.assign(person, { name: me.username, token: signed(id, me.username), role: me.role ?? me.globalRole ?? 'member' }));
	}
	const kinds = [...new Set(all.map(({ role }) => role))].sort((a, b) => /owner/i.test(b) - /owner/i.test(a));
	const chosen = new Set([...kinds.map(kind => all.find(({ role }) => role === kind)), ...all].slice(0, Number(argument('--people') ?? 8)));
	say(`${ids.length} accounts are in a room, ${all.length} can sign in, ${chosen.size} of them look: ${[...chosen].map(({ role }) => role).join(', ')}`);
	return Object.fromEntries([...chosen].map((person, at) => [`${person.role}_${at + 1}`, person]));
}

/** Every reading door that needs nothing, a room, a person or a setting, and those of up to 40 things in each room. */
async function whichDoors(owner, rooms, ids) {
	const list = [];
	for (const path of reading) {
		const words = [...path.matchAll(/\{\*?([a-z_]+)\}/g)];
		if (!words.length) { list.push(path); continue; }
		if (words.length > 1) continue;
		const [[whole, word]] = words;
		const values = word === 'key' ? POLICIES : word === 'user_id' || /^\/api\/(user|games)\//.test(path) ? ids : ['channel_id', 'parent_id', 'board_id'].includes(word) || path.startsWith('/api/channels/') ? rooms : [];
		list.push(...values.map(value => path.replace(whole, encodeURIComponent(value))));
	}
	const things = {};
	for (const room of rooms.map(encodeURIComponent)) for (const [door, deeper] of [
		[`/api/wiki/${room}/pages`, id => [`/api/wiki/${room}/pages/${id}`, `/api/wiki/${room}/pages/${id}/revisions`]], [`/api/forum/${room}/threads`, id => [`/api/forum/${room}/threads/${id}/posts`]],
		[`/api/gallery/${room}/works`, id => [`/api/gallery/${room}/works/${id}`, `/api/gallery/${room}/works/${id}/feedback`]], [`/api/incidents/${room}`, id => [`/api/incidents/${room}/${id}`]],
		[`/api/projects/${room}/tasks`, id => [`/api/projects/${room}/tasks/${id}`]], [`/api/albums?scopeType=channel&scopeId=${room}`, id => [`/api/albums/${id}`, `/api/albums/${id}/items`]]
	]) {
		const { status, body } = await owner.call(door);
		const found = status === 200 ? Object.values(body).find(Array.isArray) ?? [] : [];
		const kind = door.split(/[/?]/)[2];
		things[kind] = (things[kind] ?? 0) + found.length;
		if (door.includes('?')) list.push(door);
		for (const { id } of found.slice(0, 40)) if (id) list.push(...deeper(encodeURIComponent(id)));
	}
	say(`${rooms.length} rooms with ${Object.entries(things).map(([kind, count]) => `${count} in ${kind}`).join(', ')}; ${list.length} doors for each of them`);
	return [...new Set(list)];
}

/** Says how a start went, not what is stored. The new version has another number of its last change and two fields more. */
const OF_THIS_START = /^\/api\/(addons\/tailcat\/\w+ \| body\.(pipe|server)Port|admin\/stats \| body\.extra\.health\.(appliedCommitSeq|diskFull|olderFilesStay))$/;
/** What a value is, without what it says. */
const kind = value => value === undefined ? 'nothing' : typeof value === 'string' ? `a text of ${value.length}` : typeof value === 'object' && value ? `an object of ${Object.keys(value).length}` : String(value);
function comparePictures(title, world, before, after, changesAnyway = new Set()) {
	const answers = Object.values(before).reduce((sum, mine) => sum + Object.keys(mine).length, 0);
	const messages = Object.values(before).reduce((sum, { live }) => sum + Object.values(live.rooms ?? {}).reduce((more, { count = 0 }) => more + count, 0), 0);
	const groups = grouped(named(differences(before, after), world)), shape = ({ door, where }) => `${door} | ${where}`;
	const news = groups.filter(group => !changesAnyway.has(shape(group)) && !OF_THIS_START.test(shape(group)));
	report.pictures[title] = { answers, messages, kinds: groups.length, news: news.length };
	say(`${title}: ${answers} answers and ${messages} messages in open rooms compared; ${groups.length} kinds of difference, ${news.length} of them are neither about the start itself nor there between two starts of the old version`);
	for (const group of news) finding(`${title}: ${shape(group)}, ${group.times} times for ${group.who.size} people: ${kind(group.was)} -> ${kind(group.now)}`);
	return new Set(groups.map(shape));
}
/**
 * `home`: the later one of the two. Messages have a time to go, and it does not stop while this runs.
 * `inTheLog`: what the old version makes of its log. When that is whole, the new version takes everything
 * from there. Then a few rows are not as they were saved: earlier versions wrote some with other bytes, and
 * forgot to remove others. The server compares the fields of every saved row with the log, and says so at
 * its start when they are not the same.
 */
async function compareRows(title, before, after, home, inTheLog) {
	const tables = storedDifferences(before, after), found = [], ranOut = deletedSince(home, began), wentMeanwhile = row => ranOut.some(id => row.includes(id));
	const asInTheLog = { gone: 0, changed: 0, added: 0 };
	for (const [table, sorts] of Object.entries(tables)) for (const how of ['gone', 'changed', 'added']) {
		const rows = (table === 'messages' ? sorts[how].filter(row => !wentMeanwhile(row)) : sorts[how])
			.filter(row => { const same = inTheLog?.get(row) === after.get(row); if (inTheLog && same) asInTheLog[how]++; return !inTheLog || !same; });
		if (rows.length) found.push(`${rows.length} rows of ${table} ${how}`);
	}
	if (inOneFile(home)) {
		const wrong = await wrongEnds(home);
		if (wrong.length) found.push(`${wrong.length} messages are not over when the time of their room says so`);
	}
	report.rows[title] = { before: before.size, after: after.size, ranOut: ranOut.length, asInTheLog, found };
	const { gone, changed, added } = asInTheLog, fromThere = gone + changed + added ? `; ${changed} are as the old version writes them today, from the same log; ${gone} that its log had removed are gone, and ${added} that only the log had are there` : '';
	say(`${title}: ${before.size} stored rows compared one by one; ${found.length ? `${found.length} kinds of difference` : 'nothing lost, nothing changed'}${fromThere}${ranOut.length ? `; ${ranOut.length} messages ran out while this was going on` : ''}`);
	for (const line of found) finding(`${title}: ${line}`);
}
/** Everything beside the database, by name only. */
async function compareFiles(title, before, after) {
	const list = async home => {
		const prints = Object.fromEntries(Object.entries(await fingerprints(`${home}/data`)).filter(([name]) => !name.startsWith('wabidb/') || name === 'wabidb/root_key'));
		if (prints['upload_registry.json']) prints['upload_registry.json'] = await registerOfUploads(home);
		if (prints['seen_files.json']) prints['seen_files.json'] = await rememberedFiles(home);
		return prints;
	};
	const [was, now] = [await list(before), await list(after)];
	const changed = [...new Set([...Object.keys(was), ...Object.keys(now)])].filter(name => was[name] !== now[name]), folder = name => name.includes('/') ? `${name.split('/')[0]}/` : name;
	say(`${title}: ${Object.keys(was).length} other files compared; ${changed.length} differ`);
	for (const name of new Set(changed.map(folder))) finding(`${title}: ${name}: ${changed.filter(other => folder(other) === name).length} files are not the same`);
}
/** What the move told in the log. It names kinds of events and counts, nothing that somebody wrote. */
async function toldBy(home) {
	const logs = await readdir(`${home}/logs`).catch(() => []);
	const lines = (await Promise.all(logs.map(name => readFile(`${home}/logs/${name}`, 'utf8')))).join('\n').split('\n');
	return lines.filter(line => /one database now|the data is in wabi\.sqlite3|new form|what was in it is in the database|came from the log|were left out|cannot be used|cannot be read|were counted again|do not hold everything|stay until you delete them/.test(line)).map(line => line.replace(/^\S+\s+/, '').trim().slice(0, 400));
}

// ---------------------------------------------------------------- before the update
const base = await copyOf(given, 'base');
say(`the copy is here: ${Math.round(megabytes(`${base}/data`))} MB, ${Math.round(megabytes(`${base}/data/wabidb`))} of it the database${left.length ? `, without ${left.join(' and ')}` : ''}`);
const oldHome = await copyOf(`${base}/data`, 'old');
await settle(older, oldHome, settings(oldHome));
const ids = roomsAndPeople(oldHome);
const world = { rooms: Object.fromEntries(ids.rooms.map((id, at) => [`room_${at + 1}`, id])), files: {} };
const everybody = server => look({ ...world, people: Object.fromEntries(Object.entries(world.people).map(([name, person]) => [name, person.on(server)])) }, server, { viewers: Object.keys(world.people) });
const first = await visit('the old version', older, oldHome, async server => {
	world.people = await whoLooks(server, ids.people);
	world.doors = await whichDoors(Object.values(world.people)[0], ids.rooms, ids.people);
	return everybody(server);
});
const second = await visit('the old version, started again', older, oldHome, everybody);
const anyway = comparePictures('two starts of the old version', world, first, second, new Set());
report.findings.length = 0; // What changes by itself is no finding; it is only told.
await settle(older, oldHome, settings(oldHome));
const oldRows = await storedRows(oldHome);
/** The log alone, as after damage to the files beside it. */
async function logAlone(name) {
	const alone = await copyOf(`${base}/data`, name);
	await rm(`${alone}/data/wabidb/projections`, { recursive: true });
	await mkdir(`${alone}/data/wabidb/projections`);
	return alone;
}
let oldLogRows;
if (withALog) {
	const oldFromLog = await logAlone('old-from-the-log');
	await visit('the old version, from the log alone', older, oldFromLog);
	await settle(older, oldFromLog, settings(oldFromLog));
	oldLogRows = await storedRows(oldFromLog);
	await throwAway(oldFromLog);
}

// ---------------------------------------------------------------- the update
const home = await copyOf(`${base}/data`, 'new');
const moved = await visit('the new version, first start with the move', newer, home, everybody);
for (const line of await toldBy(home)) {
	console.log(`    it said: ${line}`);
	if (/do not hold everything|stay until you delete them/.test(line)) finding('the server says that something may be missing in the older files');
}
comparePictures('after the move', world, second, moved, anyway);
const rows = await storedRows(home);
await compareRows('after the move', oldRows, rows, home, oldLogRows);
await compareFiles('after the move', oldHome, home);
if (argument('--check')) {
	const { status, stdout, stderr } = spawnSync(resolve(argument('--check')), ['check', `${home}/data/wabidb`], { encoding: 'utf8' });
	const lines = `${stdout}${stderr}`.trim().split('\n').map(line => line.replace(/ The first is .*/, ''));
	say(`the new file, looked at by itself: ${status === 0 ? lines[0] : 'not all is well'}`);
	if (status !== 0) for (const line of lines) finding(`the new file: ${line}`);
}
comparePictures('the new version, started again', world, moved, await visit('the new version, started again', newer, home, everybody), anyway);
say(`older files beside it: ${existsSync(`${home}/data/wabidb/before-sqlite`) ? Math.round(megabytes(`${home}/data/wabidb/before-sqlite`)) : 0} MB; the database file alone: ${Math.round(megabytes(`${home}/data/wabidb/wabi.sqlite3`) * 10) / 10} MB, before ${withALog ? 'there was a log' : `${Math.round(megabytes(`${oldHome}/data/wabidb/wabi.sqlite3`) * 10) / 10} MB`}`);

if (withALog) {
	const fromLog = await logAlone('from-the-log');
	await visit('the new version, from the log alone', newer, fromLog);
	for (const line of await toldBy(fromLog)) console.log(`    it said: ${line}`);
	await compareRows('from the log alone', oldLogRows, await storedRows(fromLog), fromLog);
	await throwAway(fromLog);
}

// ---------------------------------------------------------------- the old version, and the way back
const untouched = await fingerprints(`${home}/data/wabidb`);
const wrong = await open(older, home, settings(home));
if (wrong.refusal) say('the old version refuses the new data'); else { await stop(wrong); finding('the old version starts with the new data'); }
const changed = await touched(`${home}/data/wabidb`, untouched);
if (changed.length) finding(`the old version changed ${changed.join(', ')}`);
const newest = await storedRows(home);
const beforeBack = await copyOf(`${home}/data`, 'back');
await goBackToTheLog(newer, beforeBack);
const back = await visit('the old version, after the way back', older, beforeBack, everybody);
comparePictures('after the way back', world, moved, back, anyway);
await settle(older, beforeBack, settings(beforeBack));
await compareRows('after the way back', newest, await storedRows(beforeBack), beforeBack);

const place = argument('--report');
if (place) await writeFile(place, JSON.stringify(report, null, '\t'), { mode: 0o600 });
for (const name of ['base', 'old', 'back', ...(process.argv.includes('--keep-new') ? [] : ['new'])]) await throwAway(join(root, name));
if (!process.argv.includes('--keep-new')) await throwAway(root); else say(`the moved copy is in ${home}`);
say(report.findings.length ? `${report.findings.length} things to look at` : 'nothing lost, nothing changed, and the way back works');
process.exit(report.findings.length ? 1 : 0);
