// The parts of scripts/update-rehearsal/ that need no server: what it refuses,
// what it notices, and that the runbook still has the commands it runs.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { announced } from '../update-rehearsal/announced.mjs';
import { differences, grouped, named } from '../update-rehearsal/compare.mjs';
import { onlyThisMachine } from '../update-rehearsal/server.mjs';
import { block } from '../update-rehearsal/restore.mjs';
import { judge, median } from '../update-rehearsal/statistics.mjs';

const folder = new URL('../update-rehearsal/', import.meta.url);
const run = (script, ...options) => spawnSync(process.execPath, [new URL(script, folder).pathname, ...options], { encoding: 'utf8', timeout: 20_000 });

test('only this machine is ever spoken to', () => {
	assert.equal(onlyThisMachine('http://127.0.0.1:3000'), 'http://127.0.0.1:3000');
	for (const other of ['https://chat.example.com', 'http://192.0.2.10:3000', 'http://127.0.0.1.example.com', 'http://somebody@127.0.0.1:1', 'http://localhost.example.com', 'http://0.0.0.0:3000']) assert.throws(() => onlyThisMachine(other), /not this machine/, other);
});

test('an address in the place of a program is refused', () => {
	for (const address of ['https://chat.example.com', 'ssh://host.example.com/wabi-server', 'somebody@host.example.com:/wabi-server']) {
		const { status, stderr } = run('rehearse.mjs', '--old', address, '--new', process.execPath);
		assert.notEqual(status, 0);
		assert.match(stderr, /Refused: --old takes a program file on this machine/);
	}
	const twice = run('rehearse.mjs', '--old', process.execPath, '--new', process.execPath);
	assert.match(twice.stderr, /the same file/);
});

const world = { rooms: { lobby: 'ch_1', dm_staff: 'dm-user-1-user-2' }, ids: { privateAlbum: 'album_9' } };
const seen = () => ({ member_01: { '/api/x/ch_1': { status: 200, body: { list: [{ id: 'a', text: 'one' }, { id: 'b', text: 'two' }, { id: 'c', text: 'three' }] } } } });

test('one lost, one changed and one new entry are each told by name', () => {
	const after = seen();
	const { list } = after.member_01['/api/x/ch_1'].body;
	list.shift(); list[0].text = 'other'; list.push({ id: 'd', text: 'four' });
	const told = differences(seen(), after).map(({ path }) => path.join('.'));
	assert.ok(told.includes('body.list.#a') && told.includes('body.list.#b.text') && told.includes('body.list.#d'), told.join());
	assert.ok(!told.some(path => path.includes('#c')), 'what stayed is not told');
	assert.deepEqual(differences(seen(), seen()), []);
});

test('a door that answers no more is a difference', () => {
	const after = seen(); delete after.member_01['/api/x/ch_1'];
	assert.ok(differences(seen(), after).length);
	assert.equal(grouped(named(differences(seen(), after), world))[0].door, '/api/x/<room>');
});

test('no rule for the update covers something that is gone from a room, a file or a setting', () => {
	const lost = [
		{ who: 'member_01', door: 'live', path: ['rooms', 'lobby', 'all', 'msg_1'], was: { text: 'x' } }, { who: 'nobody', door: 'file one', path: ['status'], was: 200, now: 404 },
		{ who: 'owner', door: '/api/admin/policies/auth_policy', path: ['body', 'config', 'allowGuest'], was: true, now: false }, { who: 'owner', door: '/api/server-center/reports', path: ['body', 'reports', '#1'], was: {} },
		{ who: 'member_01', door: '/api/messages/ch_1', path: ['body', 'messages', '#m', 'content'], was: 'x', now: 'y' }, { who: 'owner', door: '/api/admin/stats', path: ['body', 'overview', 'totalMessages'], was: 10, now: 9 }
	];
	for (const entry of named(lost, world)) for (const kind of ['bySelf', 'update']) assert.ok(!announced[kind].some(rule => rule.applies(entry, world)), `${kind} covers ${entry.door} ${entry.where}`);
});

const rounds = (...middles) => middles.map(middle => ({ middle, slow: middle * 2 }));
test('one odd round does not hide a slowdown, and noise is not called one', () => {
	assert.equal(judge({ old: rounds(10, 11, 12), new: rounds(20, 21, 22) }), 'WORSE by 91 %');
	assert.equal(judge({ old: rounds(20, 21, 22), new: rounds(10, 11, 12) }), 'better by 48 %');
	assert.equal(judge({ old: rounds(10, 11, 12), new: rounds(20, 21, 22), higherIsBetter: true }), 'better by 91 %');
	for (const [old, next] of [[[10, 10, 10, 10, 10], [16, 16, 16, 16, 10]], [[10, 10, 10, 10, 17], [16, 16, 16, 16, 16]], [[10, 10, 10, 10, 10], [18, 18, 18, 18, 30]]]) assert.match(judge({ old: rounds(...old), new: rounds(...next) }), /WORSE/, `${old} ${next}`);
	assert.equal(judge({ old: rounds(10, 10.2, 9.9, 10.1, 10), new: rounds(10.1, 9.9, 10.2, 10, 10.1) }), 'same');
	assert.match(judge({ old: rounds(5, 24, 6, 23, 14), new: rounds(24, 5, 23, 6, 15) }), /cannot tell/);
	assert.equal(judge({ old: rounds(1, 1), new: rounds(9, 9) }), 'too few rounds');
	assert.equal(judge({ old: [], new: rounds(1, 1, 1) }), 'nothing to compare with');
	assert.equal(median([3, 1, 2]), 2);
});

test('the same row has the same name and fingerprint in every kind of data folder', async context => {
	const { DatabaseSync } = await import('node:sqlite');
	const { changeDatabase, changeRows, deletedSince, messagesOf, notStored, rowsOf, storedDifferences, storedRows, wrongEnds } = await import('../update-rehearsal/stored.mjs');
	const root = mkdtempSync(join(tmpdir(), 'wabi-rows-')), [log, first, file] = ['log', 'first', 'file'].map(name => `${root}/${name}`);
	context.after(() => rmSync(root, { recursive: true }));
	const usual = `msg_${'0a'.repeat(16)}`, sent = [
		{ id: usual, author: 7, created: 10, body: 'hello' }, { id: 'msg_1', author: 8, created: 11, body: 'gone', edited: 20, deleted: true }, { id: 'msg_2', author: 7, created: 12, body: 'other', edited: 13 }
	];
	// As the versions with a log stored a message, and as the first version with one file did: twice, as a record.
	const number = value => { const bytes = []; for (let left = BigInt(value); ; left >>= 7n) { bytes.push(Number(left & 127n) | (left > 127n ? 128 : 0)); if (left <= 127n) return Buffer.from(bytes); } };
	const text = value => Buffer.concat([number(Buffer.byteLength(value)), Buffer.from(value)]), maybe = value => value === undefined ? Buffer.from([0]) : Buffer.concat([Buffer.from([1]), number(value * 2)]);
	const record = ({ id, author, created, body, edited, deleted }) => Buffer.concat([Buffer.alloc(10, 0xff), Buffer.from('MESG\x01'), text(id), text('ch_1'), number(author), text(''), number(created * 2), text(body), maybe(), number(0), maybe(edited), Buffer.from([deleted ? 1 : 0, 0]), number(0)]);
	const asRecords = database => {
		database.exec(`create table messages (key blob primary key, channel_id text not null, message_id text not null, author_user_id integer not null, record blob not null) without rowid;
			create table message_versions (key blob primary key, channel_id text not null, message_id text not null, record blob not null) without rowid`);
		for (const message of sent) {
			database.prepare('insert into messages values (?, ?, ?, ?, ?)').run(Buffer.from(message.id), 'ch_1', message.id, message.author, record(message));
			database.prepare('insert into message_versions values (?, ?, ?, ?)').run(Buffer.from([message.created]), 'ch_1', message.id, record(message));
		}
	};
	const once = database => {
		database.exec(`create table message_rooms (no integer primary key, id text, last integer); insert into message_rooms values (3, 'ch_1', 2);
			create table messages (n integer primary key, id any, author integer, created integer, edited integer, flags integer, body text, expires integer, rest text) strict;
			create table deleted_messages (id any, n integer, author integer, created integer, at integer, seq integer, reason integer, primary key (id, n)) strict, without rowid`);
		sent.forEach(({ id, author, created, body, edited = null, deleted }, at) => {
			const n = (3n << 34n) + BigInt(at + 1), key = id === usual ? Buffer.from(id.slice(4), 'hex') : id;
			if (deleted) database.prepare('insert into deleted_messages values (?, ?, ?, ?, ?, 5, 1)').run(key, n, author, created, edited);
			else database.prepare('insert into messages values (?, ?, ?, ?, ?, 0, ?, null, null)').run(n, key, author, created, edited, body);
		});
	};
	mkdirSync(`${log}/data/wabidb/projections`, { recursive: true });
	const older = new DatabaseSync(`${log}/data/wabidb/projections/read-model.sqlite3`);
	asRecords(older); older.exec('create table applied_commit_seq (projection text primary key, seq integer)'); older.close();
	const hex = text => Buffer.from(text).toString('hex');
	writeFileSync(`${log}/data/wabidb/projections/snapshot.json`, JSON.stringify({ watermark: 3, indexes: [['users', [{ key: hex('7'), value: hex('Ada') }]], ['events', [{ key: hex('member_joined'), value: '00' }]]] }));
	for (const [home, messages] of [[first, asRecords], [file, once]]) {
		mkdirSync(`${home}/data/wabidb`, { recursive: true });
		const newer = new DatabaseSync(`${home}/data/wabidb/wabi.sqlite3`);
		messages(newer); newer.exec('create table about (name text primary key, value); create table users (k blob primary key, v blob not null) without rowid');
		newer.prepare('insert into users values (?, ?)').run(Buffer.from('7'), Buffer.from('Ada')); newer.close();
	}
	// How long the rooms keep their messages: in a file, and then in the database.
	const times = [{ fromMicros: 0, label: '24h' }, { fromMicros: 11, label: '1h' }];
	for (const home of [log, first, file]) writeFileSync(`${home}/data/channel_retention.json`, JSON.stringify({ channels: { ch_1: '1h', ch_2: 'Never' }, epochs: { ch_1: times }, follows: { ch_3: 'ch_1' } }));
	const newer = new DatabaseSync(`${file}/data/wabidb/wabi.sqlite3`);
	newer.exec('create table keep_times (k blob primary key, v blob not null) without rowid; create table channels (key blob primary key, record blob not null)');
	for (const [room, row] of [['', 5], ['ch_1', { times }], ['ch_2', { times: [{ fromMicros: 0, label: 'forever' }] }], ['ch_3', { follows: 'ch_1' }]]) newer.prepare('insert into keep_times values (?, ?)').run(Buffer.from(room), Buffer.from(JSON.stringify(row)));
	newer.close();

	const nothing = { device: '', spoiler: false, pinned: false, files: [], answers: null, gif: null, emoji: null, emojiName: null, marked: null };
	assert.deepEqual(messagesOf(file), [
		{ room: 'ch_1', id: usual, author: '7', created: '10', text: 'hello', edited: null, after: null, ...nothing }, { room: 'ch_1', id: 'msg_1', author: '8', created: '11', deleted: '20', after: usual },
		{ room: 'ch_1', id: 'msg_2', author: '7', created: '12', text: 'other', edited: '13', after: 'msg_1', ...nothing }
	]);
	assert.equal((await storedRows(log)).size, 7);
	for (const home of [log, first, file]) {
		assert.deepEqual(storedDifferences(await storedRows(log), await storedRows(home)), {}, home);
		assert.deepEqual(notStored(home, [{ id: usual, text: 'hello' }, { id: usual, text: 'other' }, { id: 'msg_1', text: 'gone' }, { id: 'msg_3', text: 'hello' }]).length, 3);
		assert.deepEqual([deletedSince(home, 0), deletedSince(home, 1)], [['msg_1'], []]);
	}
	for (const home of [log, first, file]) {
		await changeRows(home, 'users', entries => { entries[0].value = hex('Eve'); });
		assert.deepEqual(await rowsOf(home, 'users'), [{ key: hex('7'), value: hex('Eve') }]);
	}
	assert.deepEqual(storedDifferences(await storedRows(log), await storedRows(file)), {});
	await changeRows(file, 'users', entries => { entries.pop(); });
	assert.equal(storedDifferences(await storedRows(log), await storedRows(file)).users.gone.length, 1);
	await changeRows(file, 'keep_times', entries => { entries.find(({ key }) => key === hex('ch_1')).value = hex(JSON.stringify({ times: times.slice(1) })); });
	assert.equal(storedDifferences(await storedRows(log), await storedRows(file)).keep_times.changed.length, 1);
	await changeRows(file, 'keep_times', entries => { entries.find(({ key }) => key === hex('ch_1')).value = hex(JSON.stringify({ times })); });
	// Each message goes by the time that held when it was made.
	assert.deepEqual(await wrongEnds(file), [usual, 'msg_2']);
	changeDatabase(file, 'update messages set expires = created + case when created < 11 then 86400000000 else 3600000000 end');
	assert.deepEqual(await wrongEnds(file), []);
	// Every message is there, but one stands somewhere else.
	changeDatabase(file, 'update messages set n = n + 9 where body = ?', 'hello');
	const { gone, changed, added } = storedDifferences(await storedRows(log), await storedRows(file)).messages;
	assert.deepEqual([gone.length, changed.length, added.length], [0, 2, 0]);
});

test('in the register of uploads the order of the closed names and the notes of a start say nothing', async context => {
	const { filesDifferences, registerOfUploads } = await import('../update-rehearsal/stored.mjs');
	const root = mkdtempSync(join(tmpdir(), 'wabi-uploads-'));
	context.after(() => rmSync(root, { recursive: true }));
	const home = (name, register) => {
		for (const folder of ['uploads', 'data/blobs']) mkdirSync(`${root}/${name}/${folder}`, { recursive: true });
		writeFileSync(`${root}/${name}/data/upload_registry.json`, JSON.stringify(register));
		return `${root}/${name}`;
	};
	const before = home('before', { files: { 'a.png': { size: 3 } }, revoked: ['b.png', 'c.png'] });
	const after = home('after', { files: { 'a.png': { size: 3, unchangedSince: [1, 2] } }, revoked: ['c.png', 'b.png'] });
	assert.deepEqual(await filesDifferences(before, after), []);
	assert.equal(await registerOfUploads(before), await registerOfUploads(after));
	const lost = home('lost', { files: { 'a.png': { size: 4 } }, revoked: ['c.png'] });
	assert.equal((await filesDifferences(before, lost)).length, 3);
	assert.notEqual(await registerOfUploads(before), await registerOfUploads(lost));
});

test('a stored message is read as the program that wrote it meant it', async () => {
	const { decodeMessage } = await import('../update-rehearsal/stored.mjs');
	// The bytes of core/crates/wabidb/src/tests/golden_records.rs: without a mark, layout 1, layout 2.
	const golden = readFileSync(new URL('../../core/crates/wabidb/src/tests/golden_records.rs', import.meta.url), 'utf8');
	const bytes = name => Buffer.from(new RegExp(`const ${name}: &str =\\s*"([0-9a-f]+)"`).exec(golden)[1], 'hex');
	const message = { id: '0192e3c4-5b6a-7c8d-9e0f-a1b2c3d4e5f6', room: 'ch_general', author: 7n, device: 'dev-laptop', created: 1730000000000037n, text: 'hello, wabi ✿', repeat: 'idem-2', before: [[1730000000000036n, 'hello']], edited: 1730000000000038n, deleted: false, spoiler: true, files: [{ url: '/uploads/a.pdf', name: 'a.pdf', size: 98765n }] };
	for (const name of ['MESSAGE_LEGACY', 'MESSAGE_V1']) assert.deepEqual(decodeMessage(bytes(name)), message, name);
	assert.deepEqual(decodeMessage(bytes('MESSAGE_V2')), { ...message, pinned: true, answers: 'msg_parent', gif: 'https://media.example.com/a.gif', emoji: '/uploads/wave.png', emojiName: 'wave', marked: '[]' });
	const later = bytes('MESSAGE_V2'); later[14] = 3;
	assert.throws(() => decodeMessage(later), /does not know/);
});

test('the runbook has the commands the rehearsal runs, and they bring the uploads back', () => {
	const runbook = readFileSync(new URL('../../docs/deployment/BACKUP_AND_RECOVERY.md', import.meta.url), 'utf8');
	assert.match(block(runbook, '### Binary (cargo) example'), /cp -a data\/wabi-server/);
	// The manifest goes in last: every version takes a folder with the manifest and nothing else for a new server.
	assert.deepEqual(block(runbook, '**Going back**').match(/(?<=\bmv ).+?(?= \S+ (?:\\|&&))/g), [
		'wabi.sqlite3* projections', '$(ls -d before-sqlite/global before-sqlite/projections before-sqlite/streams 2>/dev/null)', 'before-sqlite/storage-manifest.json'
	]);
	for (const heading of ['restoring the example backup above into a new, empty directory is', '### Taking back an update on the same machine']) assert.match(block(runbook, heading), /uploads/, heading);
});
