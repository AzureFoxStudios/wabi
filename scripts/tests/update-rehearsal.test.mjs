// The parts of scripts/update-rehearsal/ that need no server: what it refuses,
// what it notices, and that the runbook still has the commands it runs.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { announced } from '../update-rehearsal/announced.mjs';
import { differences, grouped, named } from '../update-rehearsal/compare.mjs';
import { onlyThisMachine } from '../update-rehearsal/server.mjs';
import { block } from '../update-rehearsal/restore.mjs';
import { judge, median, quantile } from '../update-rehearsal/statistics.mjs';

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
	assert.equal(median([3, 1, 2]), 2); assert.equal(quantile([1, 2, 3, 4], 0.95), 4);
});

test('a new door that opens to somebody it is not for is not covered', () => {
	const [entry] = named([{ who: 'nobody', door: '/api/server-center/members/5/timeouts', path: ['status'], was: 404, now: 200 }], world);
	assert.ok(!announced.update.some(rule => rule.applies(entry, world)));
	assert.ok(announced.update.some(rule => rule.applies({ ...entry, who: 'moderator' }, world)));
	assert.ok(announced.update.some(rule => rule.applies({ ...entry, now: 401 }, world)));
	assert.ok(!announced.update.some(rule => rule.applies({ ...entry, now: 500 }, world)));
});

test('only the answer to outsiders about the private album may change, an album that is gone is told', () => {
	const covered = (door, was, now) => {
		const [entry] = named([{ who: 'nobody', door, path: ['status'], was, now }], world);
		return announced.update.some(rule => rule.applies(entry, world));
	};
	assert.ok(covered('/api/albums/album_9/items', 403, 404));
	assert.ok(!covered('/api/albums/album_9/items', 200, 404), 'who could see it does not any more');
	assert.ok(!covered('/api/albums/album_1/items', 403, 404), 'another album');
});

test('the runbook has the commands the rehearsal runs, and they bring the uploads back', () => {
	const runbook = readFileSync(new URL('../../docs/deployment/BACKUP_AND_RECOVERY.md', import.meta.url), 'utf8');
	assert.match(block(runbook, '### Binary (cargo) example'), /cp -a data\/wabi-server/);
	for (const heading of ['restoring the example backup above into a new, empty directory is', '### Taking back an update on the same machine']) assert.match(block(runbook, heading), /uploads/, heading);
});
