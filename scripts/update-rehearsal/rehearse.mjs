// The rehearsal of an update, from the OLD server program to the NEW one and
// back, with made-up data on this machine only. See README.md.
//
//   node scripts/update-rehearsal/rehearse.mjs --old /path/old-wabi-server --new /path/new-wabi-server
//
// Optional: --messages 100000, --only update,back,... (parts), --data full,plain, --work FOLDER,
// --keep FOLDER (reuse the data filled by an earlier run), --old-tool and
// --new-tool (the two wabi-instance-snapshot programs, for the backups),
// --report FILE.json, --spoil NAME (see spoil.mjs: does the comparison notice?).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { announced, announcedFiles, announcedRows } from './announced.mjs';
import { differences, grouped, named } from './compare.mjs';
import { Person, pause } from './client.mjs';
import { notAsPutIn } from './expect.mjs';
import { fill, moveTo } from './fill.mjs';
import { argument, copyHome, fingerprints, killHard, newSecret, open, sha256, start, stop, throwAway, touched, twoPrograms, workFolder } from './server.mjs';
import { SPOILERS as BESIDE, SPOILERS_TABLES } from './spoil.mjs';
import { rehearseEncrypted } from './encrypted.mjs';
import { block, rehearseRestore } from './restore.mjs';
import { filesDifferences, goBackToTheLog, inOneFile, MOVED_FILES, notStored, rememberedFiles, rowsFromTheLog, rowsWrittenBy, settle, storedDifferences, wrongEnds } from './stored.mjs';
import { useNewVersion } from './use-new.mjs';
import { doorsNotTried, look, missingFromPicture } from './view.mjs';
import { load, save } from './world.mjs';

const usage = 'Usage: node scripts/update-rehearsal/rehearse.mjs --old OLD_SERVER --new NEW_SERVER';
const [older, newer] = await twoPrograms(usage);
const PARTS = ['update', 'killed', 'snapshot', 'back', 'index', 'restore', 'encrypted', 'files', 'damaged', 'secrets', 'owner'];
const wanted = (argument('--only') ?? PARTS.join()).split(',');
for (const part of wanted) assert.ok(PARTS.includes(part), `--only knows ${PARTS.join(', ')}; not ${part}`);
const messages = Number(argument('--messages') ?? 100_000);
const SPOILERS = { ...BESIDE, ...SPOILERS_TABLES }, spoiler = argument('--spoil'), backSpoiler = argument('--spoil-back');
assert.ok(!backSpoiler || SPOILERS[backSpoiler], '--spoil-back takes the same names as --spoil');
assert.ok(!spoiler || SPOILERS[spoiler], `--spoil knows ${Object.keys(SPOILERS).join(', ')}`);
const root = await workFolder('wabi-update-rehearsal-');
const kept = argument('--keep');
const clock = performance.now();
const say = text => console.log(`[${((performance.now() - clock) / 1000).toFixed(0).padStart(4)} s] ${text}`);
const report = { old: (await sha256(older)).slice(0, 16), new: (await sha256(newer)).slice(0, 16), closed: {}, compared: {}, back: {}, files: {}, findings: [] };
const short = value => { const text = value === undefined ? '(nothing)' : typeof value === 'string' ? value : JSON.stringify(value); return text.length > 150 ? `${text.slice(0, 150)}…` : text; };

/** Compares two pictures and sorts what differs into announced and not announced. */
function compare(title, world, before, after, rules) {
	const seenDoors = Object.values(before).reduce((sum, mine) => sum + Object.keys(mine).length, 0);
	assert.ok(seenDoors > 100, 'a comparison of nothing proves nothing');
	const list = named(differences(before, after), world), known = new Map(), rest = [];
	for (const entry of list) {
		const rule = rules.find(rule_ => rule_.applies(entry, world));
		if (rule) known.set(rule, (known.get(rule) ?? 0) + 1); else rest.push(entry);
	}
	const unknown = grouped(rest);
	say(`${title}: ${seenDoors} answers compared; ${list.length} differences, ${unknown.length} kinds not announced`);
	for (const [rule, list_] of known) console.log(`    announced: ${rule.text} (${list_})`);
	for (const group of unknown) {
		console.log(`    NOT ANNOUNCED: ${group.door} | ${group.where} | ${[...group.who].join(', ')} | ${short(group.was)} -> ${short(group.now)}`);
		report.findings.push({ title, door: group.door, where: group.where, who: [...group.who], was: short(group.was), now: short(group.now) });
	}
	report.compared[title] = { answers: seenDoors, announced: [...known.keys()].map(rule => rule.text), notAnnounced: unknown.length };
	return unknown;
}

/** Every thing fill-more.mjs and use-new.mjs put in, asked for by its value. */
function asPutIn(title, world, seen, options) {
	const wrong = notAsPutIn(world, seen, options);
	say(`${title}: votes, long rooms and pins ${wrong.length ? `are wrong in ${wrong.length} places` : 'are what they have to be'}`);
	for (const line of wrong.slice(0, 20)) console.log(`    NOT AS IT HAS TO BE: ${line}`);
	report.findings.push(...wrong.map(line => ({ title, line })));
}

/** Every stored row of two stopped copies. */
function compareRows(title, before, after, allowed) {
	const tables = storedDifferences(before, after);
	const bad = [];
	for (const [table, sorts] of Object.entries(tables)) for (const how of ['gone', 'changed', 'added']) if (sorts[how].length) {
		const rule = allowed[`${table} ${how}`];
		const line = `${sorts[how].length} rows of ${table} ${how}, such as ${sorts[how][0].slice(0, 120)}`;
		if (rule && sorts[how].length === rule.count) console.log(`    announced: ${line}: ${rule.text}`); else { bad.push(line); console.log(`    NOT ANNOUNCED: ${line}`); report.findings.push({ title: `${title}: stored rows`, line }); }
	}
	say(`${title}: ${before.size} stored rows compared one by one; ${bad.length ? `${bad.length} kinds of difference not announced` : 'nothing lost and nothing changed that is not announced'}`);
}

/** Every upload, key and side file of two stopped copies. */
async function compareFiles(title, before, after, allowed = []) {
	const lines = await filesDifferences(before, after), bad = lines.filter(line => !allowed.some(({ line: known }) => known.test(line)));
	say(`${title}: uploads, keys and side files compared; ${bad.length ? `${bad.length} not announced` : lines.length ? `${lines.length} differences, all announced` : 'every byte and every value is the same'}`);
	for (const line of bad) { console.log(`    NOT ANNOUNCED: ${line}`); report.findings.push({ title: `${title}: files`, line }); }
}
/** All that is stored: `before` is a stopped copy that `writer` left, `home` one that `program` left. */
async function compareStored(title, writer, before, program, home, { rows = {}, files = [] } = {}) {
	const was = await rowsWrittenBy(writer, before), now = await rowsWrittenBy(program, home);
	compareRows(title, was, now, rows);
	if (program === newer) {
		const wrong = await wrongEnds(home);
		expect(`${title}: every message is over when the time of its room says so`, !wrong.length, `${wrong.length} are not, such as ${wrong[0]}`);
	}
	await compareFiles(title, before, home, files);
	// A damaged file beside the log is no loss as long as the log holds everything.
	if (writer === older && program === newer && !inOneFile(before)) compareRows(`${title}, read from the log alone`, was, await rowsFromTheLog(program, before), rows);
}
/** An outcome the page and the runbook tell the owner: another one is a finding. */
function expect(title, ok, seen) { if (!ok) { console.log(`    NOT AS THE PAGE SAYS: ${title}: ${seen}`); report.findings.push({ title, seen: String(seen) }); } }

// ---------------------------------------------------------------- filling
async function filled(name, options) {
	const home = join(kept ?? root, `base-${name}`);
	if (existsSync(`${home}/world.json`)) { say(`${name}: reusing ${home}`); return load(home); }
	await mkdir(home, { recursive: true });
	const server = await start(older, home);
	const world = await fill(server, { ...options, say: text => say(`${name}: ${text}`) });
	report.closed[`${name}: the old version stops`] = Math.round(await stop(server));
	await settle(older, home);
	await save(world, home);
	return world;
}
const base = name => join(kept ?? root, `base-${name}`);
const [world, plain, large] = await Promise.all([filled('full', { messages: 2000 }), filled('plain', { messages: 300, settings: false }), messages > 2000 ? filled('large', { messages }) : undefined]);
/** `full`, and after it everything use-new.mjs can use: every kind of row there is, stored by the old version. */
async function usedToo() {
	const home = base('used');
	if (existsSync(`${home}/world.json`)) { say(`used: reusing ${home}`); return load(home); }
	await copyHome(base('full'), home);
	const server = await start(older, home);
	const more = await useNewVersion(moveTo(world, server), server);
	await stop(server);
	await settle(older, home);
	await save(more, home);
	return more;
}
const used = await usedToo();
// What is about the log of an older OLD. One file has none: there is nothing to read again, and no older files stand beside it.
const oneFile = inOneFile(base('full')), ofALog = oneFile ? wanted.filter(part => ['snapshot', 'index'].includes(part)) : [];
if (ofALog.length) { for (const part of ofALog) wanted.splice(wanted.indexOf(part), 1); say(`left out, because the old version has no log: ${ofALog.join(', ')}`); }
const LARGE_VIEWERS = ['owner', 'member_01', 'guest'];
for (const [name, value] of Object.entries(world.ids)) if (/refused/i.test(name) && value) say(`the old version refused while filling: ${name}: ${short(value)}`);
say(`doors not tried, for want of a made-up thing: ${doorsNotTried(world).join(', ')}`);

/** A picture of what everybody sees with this program on a copy of this data. */
async function picture_(program, from, name, people, { viewers, keep, before } = {}) {
	const home = await copyHome(from, join(root, name));
	if (before) await before(home);
	const server = await start(program, home);
	const seen = await look(moveTo(people, server), server, { viewers });
	report.closed[`${name}: start`] = Math.round(server.readyMs);
	report.closed[`${name}: stop`] = Math.round(await stop(server));
	if (!keep) await throwAway(home);
	return { seen, home };
}

// The old version read from its files, twice: what differs here changes by itself and is no fault of the update.
const pictures = {};
const oldPicture = async name => pictures[name] ??= (await picture_(older, base(name), `old-${name}`, { full: world, used, plain, large }[name], { viewers: name === 'large' ? LARGE_VIEWERS : undefined })).seen;
if (wanted.some(part => ['update', 'killed', 'snapshot', 'back', 'restore'].includes(part))) {
	for (const [name, people] of [['full', world], ['plain', plain]]) assert.deepEqual(missingFromPicture(people, await oldPicture(name)), [], `the old version shows everything that was put in (${name})`);
	for (const [name, people] of [['full', world], ['plain', plain], ['used', used]]) asPutIn(`old version (${name})`, people, await oldPicture(name));
	const answered = new Set(Object.values(await oldPicture('full')).flatMap(mine => Object.entries(mine).filter(([, answer]) => answer.status < 300).map(([door]) => door.replace(/[?].*/, ''))));
	const silent = grouped(named(Object.entries((await oldPicture('full')).owner).filter(([door]) => door.startsWith('/') && !answered.has(door.replace(/[?].*/, ''))).map(([door]) => ({ who: 'owner', door, path: [] })), world)).map(({ door }) => door);
	say(`doors that refuse everybody in the old version, so that comparing them says little: ${silent.join(', ')}`);
	say('the old version shows everything that was put in, so a loss can be noticed');
}

// ---------------------------------------------------------------- the update
if (wanted.includes('update')) {
	const again = await picture_(older, base('full'), 'old-full-again', world);
	compare('old version, restarted twice', world, await oldPicture('full'), again.seen, announced.bySelf);
	for (const [name, people] of Object.entries({ full: world, used, plain, ...(large ? { large } : {}) }).filter(([name]) => !argument('--data') || argument('--data').split(',').includes(name))) {
		const viewers = name === 'large' ? LARGE_VIEWERS : undefined;
		const before = await oldPicture(name);
		const home = await copyHome(base(name), join(root, `new-${name}`));
		if (spoiler && name === 'full') { say(`SPOILED ON PURPOSE: ${await SPOILERS[spoiler](home, people)}`); }
		const server = await start(newer, home);
		const first = await look(moveTo(people, server), server, { viewers });
		compare(`updated (${name})`, people, before, first, announced.update);
		asPutIn(`updated (${name})`, people, first);
		const stopped = await stop(server);
		await compareStored(`updated (${name})`, older, base(name), newer, home, { rows: announcedRows.update, files: announcedFiles.update });
		const second = await start(newer, home);
		const again_ = await look(moveTo(people, second), second, { viewers });
		compare(`updated, second start (${name})`, people, first, again_, announced.bySelf);
		report.closed[`${name}: first start of the new version`] = Math.round(server.readyMs);
		report.closed[`${name}: the new version stops`] = Math.round(stopped);
		report.closed[`${name}: second start of the new version`] = Math.round(second.readyMs);
		await stillWorks(`updated (${name})`, moveTo(people, second), second);
		await stop(second);
		await throwAway(home);
	}
}

/** The people go on using the server: every door that writes, once, for those who may. */
async function stillWorks(title, people, server) {
	// A staff room answers like one that is not there.
	const closed = 404;
	const { owner, member_01, member_02, guest, bot_helper, bot_news } = people.people;
	const { rooms: R, ids: I } = people;
	const checks = {
		'everybody can type their password': async () => { for (const [name, person] of Object.entries(people.people)) if (!/^(guest|bot)/.test(name) && name !== 'member_08') await new Person(person.name, server).signIn(person.password); },
		'a banned member stays out': async () => { const { status, body } = await new Person(people.people.member_08.name, server).call('/api/auth/login', { method: 'POST', body: { username: people.people.member_08.name, password: 'Made-Up-Password-2026!' } }); assert.ok(status === 401 || status === 403, `${status} ${JSON.stringify(body)}`); assert.match(JSON.stringify(body), /ban|disabled|not active|revoked|unavailable/i); },
		'the sign-ins from before still work': async () => { for (const name of ['owner', 'admin_one', 'member_01', 'member_30', 'guest']) await people.people[name].ok('/api/user/me'); },
		'they can be renewed': async () => { const one = people.people.member_29; await one.post('/api/auth/refresh', { refreshToken: one.refresh }); },
		'a sign-in that was ended stays ended': async () => assert.equal((await Object.assign(new Person('made_up_signed_out', server), { token: I.signedOutToken }).lasting(people.secret).call('/api/user/me')).status, 401),
		'a renewed bot key works and the old one does not': async () => { await bot_news.ok('/api/bot/rooms'); assert.equal((await bot_news.call('/api/bot/rooms', { token: I.oldBotKey })).status, 401); },
		'a bot writes': async () => bot_news.post('/api/bot/send-message', { channel_id: R.lobby, content: 'made-up news after the change' }),
		'members and guests write, live': async () => { for (const person of [member_01, guest]) { await person.connect(); await person.enter(R.lobby); await person.say(R.lobby, 'still here'); } },
		'an encrypted chat goes on': async () => { await member_01.whisper(R.dm_secret, 'still secret'); await member_02.connect(); const last = (await member_02.enter(R.dm_secret)).at(-1); assert.equal(await member_02.unwhisper(R.dm_secret, last.text), 'still secret'); },
		'an AI app that was signed in goes on': async () => { for (const key of ['server_ai', 'project_ai']) { const answer = await people.apps[key].on(server).rpc('tools/list'); assert.ok(answer.result?.tools?.length, `${key}: ${JSON.stringify(answer).slice(0, 200)}`); } },
		'the invite works where people may register, and not where the owner closed that': async () => { const guest_ = new Person('made_up_invited', server); const answer = await guest_.call('/api/auth/register', { method: 'POST', body: { username: guest_.name, password: 'Made-Up-Password-2026!', inviteToken: I.inviteToken } }); assert.equal(answer.status, people.settings ? 403 : 200, JSON.stringify(answer.body)); },
		'wiki, forum and cards take changes': async () => { await member_02.post(`/api/forum/${R.forum}/threads/${I.thread}/posts`, { body: 'after the change' }); await member_01.post(`/api/wiki/${R.wiki}/pages`, { title: 'After the change', body: 'x' }); await member_01.post(`/api/projects/${R.project}/tasks`, { operationId: crypto.randomUUID(), title: 'After', status: 'todo', priority: 'low' }); },
		'a forum vote, pressed twice': async () => { for (let time = 0; time < 2; time++) await people.people.member_30.post(`/api/forum/${R.forum}/threads/${I.thread}/posts/${I.posts[0]}/vote`, { direction: 'up' }); },
		'a timed-out member cannot write': async () => { const { member_05 } = people.people; await member_05.connect(); await member_05.enter(R.lobby); await assert.rejects(member_05.say(R.lobby, 'should not pass'), /timed out/i); },
		'a member with a room ban cannot enter': async () => { const { member_10 } = people.people; await member_10.connect(); await assert.rejects(member_10.enter(R.lobby), /access denied/); assert.equal((await member_10.call(`/api/messages/${R.lobby}`)).status, 403); },
		'a member does not get into staff rooms': async () => { for (const room of [R.mods_only, R.admins_only]) { assert.equal((await people.people.member_25.call(`/api/channels/${room}/join`, { method: 'POST' })).status, closed); assert.equal((await people.people.member_25.call(`/api/messages/${room}`)).status, closed); } },
		'a moderator does not get into the room of the admins': async () => assert.equal((await people.people.moderator.call(`/api/messages/${R.admins_only}`)).status, closed),
		'a bot stays out of a human space': async () => { const { status } = await bot_helper.call(`/api/messages/${R.human}`); assert.ok(status === 403 || status === 404, String(status)); assert.ok((await owner.call('/api/bot/channel-access', { method: 'POST', headers: await owner.proven(), body: { botUserId: bot_helper.id, channelId: R.human, allow: true } })).status >= 400); },
		'a bot that was switched off stays off': async () => assert.equal((await people.people.bot_off.call('/api/bot/rooms')).status, 401),
		'only the two of them open a private chat': async () => { for (const name of ['owner', 'member_03']) assert.equal((await people.people[name].call(`/api/messages/${R.dm_secret}`)).status, 403, name); },
		'a bot whose answers wait for a call has its rooms': async () => bot_helper.ok('/api/bot/rooms')
	};
	const failed = [];
	for (const [name, check] of Object.entries(checks)) await check().catch(error => { failed.push(`${name}: ${error.message.slice(0, 300)}`); });
	for (const person of Object.values(people.people)) person.disconnect();
	say(`${title}: ${Object.keys(checks).length - failed.length} of ${Object.keys(checks).length} things people do go on working`);
	for (const line of failed) { console.log(`    DOES NOT WORK: ${line}`); report.findings.push({ title, does: line }); }
	return failed;
}

/** Eight people write without pause and the server is killed in the middle. Returns what it had accepted. */
async function killWhileWriting(program, home, people) {
	const server = await start(program, home);
	const here = moveTo(people, server);
	const accepted = [];
	const writers = ['member_01', 'member_02', 'member_03', 'member_06', 'member_07', 'admin_one', 'admin_two', 'owner'];
	for (const name of writers) { await here.people[name].connect(); await here.people[name].enter(here.rooms.long); }
	let killed = false;
	const work = writers.map(async name => { for (let at = 0; !killed; at++) { const text = `before the crash ${name} ${at}`; const id = await Promise.race([here.people[name].say(here.rooms.long, text), server.exited]).catch(() => null); if (id) accepted.push({ id, text }); } });
	await pause(2500);
	killed = true;
	await killHard(server);
	await Promise.allSettled(work);
	for (const person of Object.values(here.people)) person.disconnect();
	assert.ok(accepted.length > 50, `the crash came while people were writing (${accepted.length} messages were accepted)`);
	return accepted;
}
/** Asked of the stopped copy: a room shows only its last hundred messages. */
function allThere(title, home, accepted) {
	const lost = notStored(home, accepted);
	say(`${title}: ${accepted.length - lost.length} of ${accepted.length} messages accepted before the crash are there`);
	if (lost.length) report.findings.push({ title, lost: lost.length });
}

// ---------------------------------------------------------------- a crash, a missing snapshot
if (wanted.includes('killed')) {
	const crashed = await copyHome(base('full'), join(root, 'crashed'));
	const accepted = await killWhileWriting(older, crashed, world);
	const before = await picture_(older, crashed, 'old-after-crash', world);
	const home = await copyHome(crashed, join(root, 'new-after-crash'));
	const server = await start(newer, home);
	report.closed['full, killed hard: first start of the new version'] = Math.round(server.readyMs);
	const now = await look(moveTo(world, server), server);
	compare('updated after a crash', world, before.seen, now, announced.update);
	asPutIn('updated after a crash', world, now, { more: true });
	await stop(server);
	await compareStored('updated after a crash', older, crashed, newer, home, { rows: announcedRows.update, files: announcedFiles.update });
	allThere('updated after a crash', home, accepted);
}
if (wanted.includes('snapshot')) {
	const bare = await copyHome(base('full'), join(root, 'no-snapshot'));
	await rm(`${bare}/data/wabidb/projections/snapshot.json`);
	const server = await start(newer, bare);
	report.closed['full, without its snapshot: first start of the new version'] = Math.round(server.readyMs);
	compare('updated without the snapshot', world, await oldPicture('full'), await look(moveTo(world, server), server), announced.update);
	await stop(server);
	await compareStored('updated without the snapshot', older, base('full'), newer, bare, { rows: announcedRows.update, files: announcedFiles.update });
	if (large) {
		// And everything read again from the log, the longest a start can take.
		const home = await copyHome(base('large'), join(root, 'no-snapshot-large'));
		for (const name of await readdir(`${home}/data/wabidb/projections`)) await rm(`${home}/data/wabidb/projections/${name}`);
		const server = await start(newer, home);
		report.closed['large, everything read again from the log: first start of the new version'] = Math.round(server.readyMs);
		await stop(server);
		compareRows('large, everything read again from the log', await rowsWrittenBy(older, base('large')), await rowsWrittenBy(newer, home), announcedRows.update);
		await throwAway(home);
	}
}

// ---------------------------------------------------------------- going back, and forward again
if (wanted.includes('back')) {
	const before = await oldPicture('full');
	// `--ways clean,chat` takes only those, so that several processes can share them.
	const WAYS = [...(oneFile ? [] : ['kept']), 'halfway', 'unused', 'clean', 'crashed', 'chat'], ways = argument('--ways')?.split(',') ?? WAYS;
	for (const way of ways) assert.ok(WAYS.includes(way), `--ways knows ${WAYS.join(', ')}; not ${way}`);
	const goes = (...names) => names.some(name => ways.includes(name));
	const runbook = await readFile(new URL('../../docs/deployment/BACKUP_AND_RECOVERY.md', import.meta.url), 'utf8');
	const putBack = block(runbook, '**Going back**').replaceAll('data/wabi-server', 'data');
	// The old files still stand beside the new one: put back with the commands of the runbook.
	if (goes('kept')) {
		const title = 'back to the kept files', home = await copyHome(base('full'), join(root, 'back-kept'));
		let server = await start(newer, home);
		const { owner } = moveTo(world, server).people;
		await owner.connect(); await owner.enter(world.rooms.lobby); await owner.say(world.rooms.lobby, 'written after the update, and lost'); owner.disconnect();
		await stop(server);
		const { status, stderr } = spawnSync('bash', ['-ec', putBack], { cwd: home, encoding: 'utf8' });
		expect(`${title}: the commands of the runbook work`, status === 0, stderr);
		server = await start(older, home);
		compare(title, world, before, await look(moveTo(world, server), server), announced.back);
		await stop(server);
		compareRows(title, await rowsWrittenBy(older, base('full')), await rowsWrittenBy(older, home), {});
		await throwAway(home);
	}
	// Somebody is called away in the middle of the steps, and a server starts: `restart: unless-stopped`, or another
	// person. Then it is this community or nothing, and never a new, empty server that belongs to whoever comes first.
	if (goes('halfway')) {
		const since = await copyHome(base('plain'), join(root, 'halfway'));
		await stop(await start(newer, since));
		// `mv` moves its files one after the other. This one stops after so many.
		const tools = join(root, 'halfway-tools');
		await mkdir(tools);
		await writeFile(`${tools}/mv`, `#!/bin/bash
to="\${@: -1}"
for from in "\${@:1:$#-1}"; do
	left=$(cat "$MOVES"); [ "$left" -gt 0 ] || exit 1
	/bin/mv "$from" "$to" || exit 2
	echo $((left - 1)) > "$MOVES"
done
`, { mode: 0o755 });
		const steps = {
			'the commands of the runbook': async (home, most) => {
				await writeFile(`${home}/moves`, String(most));
				return spawnSync('bash', ['-ec', putBack], { cwd: home, encoding: 'utf8', env: { PATH: `${tools}:${process.env.PATH}`, MOVES: `${home}/moves` } }).status === 0;
			},
			'what --write-older-files prints': async (home, most) => await goBackToTheLog(newer, home, most) <= most
		};
		if (oneFile) delete steps['the commands of the runbook'];
		for (const [title, go] of Object.entries(steps)) {
			for (let most = 0, done = false; !done; most++) {
				const left = await copyHome(since, join(root, 'halfway-left'));
				done = await go(left, most);
				const what = `${title}, ${done ? 'all of it' : `stopped after ${most} moves`}`, seen = [];
				for (const [which, program] of [['old', older], ['new', newer]]) {
					const tried = await copyHome(left, join(root, `halfway-${which}`)), files = await fingerprints(`${tried}/data`);
					const server = await open(program, tried);
					if (server.refusal) {
						const changed = await touched(`${tried}/data`, files);
						expect(`${what}: the ${which} version refuses and changes nothing`, !changed.length, changed.join());
						seen.push(`${which} refuses`);
					} else {
						const { setupRequired } = await (await fetch(`${server.origin}/api/setup/status`)).json();
						expect(`${what}: what the ${which} version starts is the community`, setupRequired === false, 'a new, empty server');
						seen.push(`${which} starts`);
						await stop(server);
					}
					await throwAway(tried);
				}
				expect(`${what}: the old version starts when everything is done, and not before`, seen.includes('old starts') === done, seen.join());
				console.log(`    ${what}: ${seen.join(', ')}`);
				assert.ok(most < 30, 'the steps have an end');
				await throwAway(left);
			}
		}
		await throwAway(since);
	}
	// Started once and taken back at once.
	if (goes('unused')) {
		const unused = await copyHome(base('full'), join(root, 'updated-unused'));
		await stop(await start(newer, unused));
		await goBack('at once, nothing written since', unused, world, before);
	}
	if (goes('clean', 'crashed')) {
		const since = await copyHome(base('full'), join(root, 'used-since'));
		let server = await start(newer, since);
		const people = await useNewVersion(moveTo(world, server), server);
		await stop(server);
		// Read after a restart: a running server still shows fields it does not keep.
		server = await start(newer, since);
		const full = await look(moveTo(people, server), server);
		await stop(server);
		asPutIn('everything used since the update', people, full);
		if (goes('clean')) await goBack('after everything was used', await copyHome(since, join(root, 'back-clean')), people, full);
		if (goes('crashed')) {
			const crashed = await copyHome(since, join(root, 'back-crashed'));
			const accepted = await killWhileWriting(newer, crashed, people);
			await goBack('after everything was used, killed hard', crashed, people, undefined, { accepted });
		}
	}
	if (goes('chat')) {
		const chat = await copyHome(base('full'), join(root, 'only-chat'));
		const accepted = await killWhileWriting(newer, chat, world);
		await goBack('after nothing but chat, killed hard', chat, world, undefined, { accepted });
	}

	async function goBack(title, home, who, seen, { accepted } = {}) {
		// What the new version left, before anything else opens it.
		const more = Boolean(accepted), files = await fingerprints(`${home}/data`), left = await copyHome(home, `${home}-as-left`);
		// The old version must leave alone what it cannot read.
		const asItIs = await open(older, home);
		expect(`back ${title}: the old version does not start on the one file`, Boolean(asItIs.refusal), 'it starts');
		if (asItIs.origin) await stop(asItIs);
		// Every start notes which files it saw, and whoever opens the database first after a hard stop
		// brings what lies in the journal beside it into the file. Neither changes what is stored. (A
		// version with a log does not open the file, so after an ordinary stop it has to stay as it is.)
		let rows;
		const sameRows = () => rows ??= (async () => (more || oneFile) && !Object.keys(storedDifferences(await rowsWrittenBy(newer, left), await rowsWrittenBy(newer, home))).length)();
		const theSame = {
			'seen_files.json': async () => await rememberedFiles(left) === await rememberedFiles(home),
			'wabidb/wabi.sqlite3': sameRows,
			'wabidb/wabi.sqlite3-wal': sameRows
		};
		const changed = [];
		for (const name of await touched(`${home}/data`, files)) if (!await theSame[name]?.()) changed.push(name);
		expect(`back ${title}: and changes nothing`, !changed.length, changed.join());
		report.back[title] = { asItIs: asItIs.refusal?.slice(-400) };
		console.log(`    on the one file the old version says: ${short(asItIs.refusal)}`);

		seen ??= (await picture_(newer, home, 'before-going-back', who)).seen;
		const began = performance.now();
		await goBackToTheLog(newer, home);
		const written = Math.round(performance.now() - began);
		const server = await start(older, home);
		Object.assign(report.back[title], { written, start: Math.round(server.readyMs) });
		say(`BACK ${title}: the older files are written in ${written} ms, and the old version starts after ${Math.round(server.readyMs)} ms`);
		const now = await look(moveTo(who, server), server);
		compare(`back ${title}`, who, seen, now, announced.back);
		asPutIn(`back ${title}`, who, now, { more });
		await stop(server);
		if (accepted) allThere(`back ${title}`, home, accepted);
		if (backSpoiler) say(`SPOILED ON PURPOSE after the old version: ${await SPOILERS[backSpoiler](home, who)}`);
		await compareStored(`back ${title}`, newer, left, older, home, { rows: announcedRows.back });

		// Forward again, as it was left. (Reading changes nothing, so the pictures can be compared.)
		const again = await copyHome(home, `${home}-forward`);
		const forward = await start(newer, again);
		say(`FORWARD again ${title}: starts after ${Math.round(forward.readyMs)} ms`);
		const then = await look(moveTo(who, forward), forward);
		compare(`forward again ${title}`, who, seen, then, announced.update);
		asPutIn(`forward again ${title}`, who, then, { more });
		await stop(forward);
		await compareStored(`forward again ${title}`, newer, left, newer, again, { rows: announcedRows.back });
		if (accepted) allThere(`forward again ${title}`, again, accepted);
		await throwAway(again);

		// And after people went on using the old version for a while.
		const busy = await start(older, home);
		await stillWorks(`back ${title}`, moveTo(who, busy), busy);
		await stop(busy);
		await compareStored(`forward again ${title}, after the old version was used`, newer, left, newer, home, { rows: announcedRows.used, files: announcedFiles.used });
		const last = await start(newer, home);
		const pressed = { ...who, votes: { ...who.votes, [who.ids.posts[0]]: { ...who.votes[who.ids.posts[0]], presses: [...who.votes[who.ids.posts[0]].presses, ['member_30', 'up']] } } };
		asPutIn(`forward again ${title}, after the old version was used`, pressed, await look(moveTo(pressed, last), last, { viewers: ['member_01', 'member_03'] }), { more: true });
		await stop(last);
		await throwAway(left);
		await throwAway(home);
	}
}

// ---------------------------------------------------------------- the documented way back: the backup
if (wanted.includes('restore')) {
	await rehearseRestore({ root, base: base('full'), world, older, newer, say, report, look, compare, compareRows, compareFiles, announcedFiles, moveTo, announced, before: await oldPicture('full'), tool: argument('--old-tool') });
}

// ---------------------------------------------------------------- encrypted backups, stopped and live
if (wanted.includes('encrypted')) {
	const [oldTool, newTool] = [argument('--old-tool'), argument('--new-tool')];
	if (oldTool && newTool) await rehearseEncrypted({ root, base: base('full'), world, older, newer, oldTool, newTool, say, expect, compareRows, compareFiles, moveTo });
	else say('encrypted backups: left out, because it takes both tools (--old-tool, --new-tool)');
}

// ---------------------------------------------------------------- the files beside the database
if (wanted.includes('files')) {
	const STOPS = ['upload_registry.json'];
	const names = (await readdir(`${base('full')}/data`)).filter(name => /\.jsonl?$/.test(name)).sort();
	say(`files beside the database: ${names.join(', ')}`);
	const whole = (await picture_(newer, base('full'), 'new-reference', world)).seen;
	for (const name of names) {
		const home = await copyHome(base('full'), join(root, `without-${name}`));
		await rm(`${home}/data/${name}`);
		const server = await open(newer, home);
		expect(`without ${name} the new version ${STOPS.includes(name) ? 'does not start' : 'starts'}`, Boolean(server.refusal) === STOPS.includes(name), server.refusal ?? 'it starts');
		if (server.refusal) { report.files[name] = { missing: 'does not start', words: server.refusal.slice(0, 400) }; console.log(`    without ${name}: does not start: ${server.refusal.split('\n').pop().slice(0, 300)}`); }
		else {
			const now = await look(moveTo(world, server), server, { viewers: ['owner', 'member_01', 'member_05', 'bot_helper', 'nobody'] });
			const rows = grouped(named(differences(Object.fromEntries(Object.entries(whole).filter(([who]) => now[who])), now), world).filter(entry => !announced.bySelf.some(rule => rule.applies(entry, world))));
			report.files[name] = { missing: 'starts', differences: rows.length, examples: rows.slice(0, 6).map(row => `${row.door} ${row.where}: ${short(row.was)} -> ${short(row.now)}`) };
			console.log(`    without ${name}: starts; ${rows.length} kinds of answer are different, such as ${rows.slice(0, 3).map(row => `${row.door} ${row.where}`).join('; ')}`);
			await stop(server);
		}
		await throwAway(home);
	}
	// The same after the update: the new version knows by then which files there were, and opens nothing they had closed.
	const since = await copyHome(base('full'), join(root, 'lost-later'));
	await stop(await start(newer, since));
	for (const name of ['server_center.json', 'ai_spaces.json', 'admin_policies.json']) {
		const home = await copyHome(since, join(root, `later-without-${name}`));
		await rm(`${home}/data/${name}`);
		const server = await start(newer, home), { people: P, rooms: R } = moveTo(world, server);
		const status = async (person, path) => (await person.call(path)).status;
		const seen = { owner: await status(P.owner, '/api/channels'), member: await status(P.member_01, '/api/channels'), staffRoom: await status(P.member_01, `/api/messages/${R.mods_only}`), botInHumanRoom: await status(P.bot_helper, `/api/messages/${R.human}`) };
		const ownerOnly = name === 'server_center.json';
		expect(`${name} lost after the update opens nothing${ownerOnly ? ', and only the owner is let in' : ''}`, seen.owner === 200 && seen.staffRoom !== 200 && seen.botInHumanRoom !== 200 && (seen.member === 200) === !ownerOnly, JSON.stringify(seen));
		report.files[`${name}, lost after the update`] = seen;
		console.log(`    ${name} lost after the update: ${JSON.stringify(seen)}`);
		await stop(server); await throwAway(home);
	}
	await throwAway(since);
}

// ---------------------------------------------------------------- the same files, cut off in the middle
if (wanted.includes('damaged')) {
	// docs/deployment/BACKUP_AND_RECOVERY.md, "A damaged small file": these stop the start.
	const STOPS = ['bots.json', 'server_center.json', ...MOVED_FILES, 'node_registry.json', 'ai_connections.json', 'upload_registry.json', 'blacklist.txt', 'wabidb/root_key'];
	const names = [...(await readdir(`${base('full')}/data`)).filter(name => /\.jsonl?$/.test(name)), 'blacklist.txt', 'jwt_secret', 'wabidb/root_key'].sort();
	for (const name of names) {
		const home = await copyHome(base('full'), join(root, `damaged-${name.replace('/', '-')}`)), path = `${home}/data/${name}`;
		const bytes = await readFile(path), half = bytes.subarray(0, Math.floor(bytes.length / 2));
		await writeFile(path, half);
		const server = await open(newer, home), stops = STOPS.includes(name);
		// The bans stand in any order. Cut off in a reason, the last one still says who is banned, and then it holds.
		if (name !== 'blacklist.txt') expect(`with ${name} cut in half the new version ${stops ? 'does not start' : 'starts'}`, Boolean(server.refusal) === stops, server.refusal ?? 'it starts');
		let told = server.refusal?.split('\n').pop().slice(0, 300);
		if (server.origin) {
			const { people: P, rooms: R } = moveTo(world, server);
			const status = async (person, path_) => (await person.call(path_)).status;
			const seen = { owner: await status(P.owner, '/api/channels'), staffRoom: await status(P.member_01, `/api/messages/${R.mods_only}`), botInHumanRoom: await status(P.bot_helper, `/api/messages/${R.human}`), privateChat: await status(P.owner, `/api/messages/${R.dm_secret}`), banned: await status(P.member_08, '/api/channels') };
			expect(`${name} cut in half opens nothing`, seen.owner === 200 && [seen.staffRoom, seen.botInHumanRoom, seen.privateChat, seen.banned].every(answer => answer >= 400), JSON.stringify(seen));
			told = JSON.stringify(seen);
			await stop(server);
		}
		// What is left of it is all that a person can still save something from. Not of
		// the list of files that were there: the server makes that one anew.
		const around = await readdir(path.slice(0, path.lastIndexOf('/')));
		const copies = await Promise.all(around.filter(file => file.startsWith(name.split('/').pop())).map(file => readFile(join(path, '..', file))));
		const kept_ = copies.some(copy => copy.subarray(0, half.length).equals(half));
		if (name !== 'seen_files.json') expect(`the damaged ${name} is kept`, kept_, around.filter(file => file.startsWith(name)).join());
		report.files[`${name}, cut in half`] = { starts: Boolean(server.origin), told, kept: kept_ };
		console.log(`    ${name} cut in half: ${server.origin ? 'starts' : 'does not start'}: ${told}`);
		await throwAway(home);
	}
}

// ---------------------------------------------------------------- a copy without a part of the index
if (wanted.includes('index')) {
	const home = await copyHome(base('plain'), join(root, 'index')), index = folder => `${folder}/data/wabidb/global/commit-index`;
	const files = async () => (await readdir(index(home))).sort();
	const owner = server => moveTo(plain, server).people.owner;
	const room = plain.rooms.lobby, texts = ['the first', 'the second', 'the third', 'the last'].map(turn => `${turn} message around the hole`);
	const write = async (folder, ...said) => {
		const server = await start(older, folder), person = owner(server);
		await person.connect(); await person.enter(room);
		for (const text of said) await person.say(room, text);
		person.disconnect();
		await stop(server);
	};
	/** Which of the messages are there, and what the server says at its start about the older files. */
	const look_ = async (server, person) => {
		await person.connect();
		const messages = (await person.enter(room)).map(({ text }) => text);
		person.disconnect();
		let told = '';
		for (let tries = 0; !told && tries < 50; tries++) {
			told = server.output().split('\n').find(line => line.includes('stay until you delete them')) ?? '';
			if (!told) await pause(100);
		}
		return { there: texts.map(text => messages.includes(text)).join(), told };
	};
	const newest = await copyHome(home, join(root, 'index-newest'));
	const before = await files();
	for (const text of texts.slice(0, 3)) await write(home, text);
	const hole = (await files()).filter(name => !before.includes(name))[1];
	assert.ok(hole, 'every start of the old version begins a file of the index');
	const lost = await readFile(`${index(home)}/${hole}`);
	await rm(`${index(home)}/${hole}`);
	// As in a copy of a running server: the log alone.
	await rm(`${home}/data/wabidb/projections`, { recursive: true });

	// Who has such a folder may have gone on with the old version already. It reads the index up
	// to the hole and says nothing. Then it saves its tables with the number of its next change,
	// as if they had everything before it.
	const used = await copyHome(home, join(root, 'index-used'));
	await write(used, texts[3]);
	// And somebody can have found the file again after that. Then the log is whole, and only the
	// saved tables lack something.
	const whole = await copyHome(used, join(root, 'index-whole'));
	await writeFile(`${index(whole)}/${hole}`, lost);

	for (const [folder, what, left] of [[home, `without ${hole}`, 'true,false,true,false'], [used, 'and after the old version went on with it', 'true,false,true,true']]) {
		const complete = await fingerprints(`${folder}/data`), first = await open(newer, folder);
		expect(`${what} the new version does not start`, Boolean(first.refusal), 'it starts');
		const helps = ['Put the complete folder back from a backup, or from the original. Do not go back to the older version', 'start once with WABIDB_ACCEPT_MISSING_CHANGES=yes'];
		expect(`${what} it names the file and says what helps`, [hole, ...helps].every(part => first.refusal?.includes(part)), first.refusal);
		const changed = await touched(`${folder}/data`, complete);
		expect(`${what} it changes nothing`, !changed.length, changed.join());
		console.log(`    ${what} the new version says: ${short(first.refusal)}`);

		// There is no complete copy anywhere, so the last thing it says is done, once. One of the
		// missing changes can have been a new password, so everybody signs in again, once.
		let signIn;
		for (const env of [{ WABIDB_ACCEPT_MISSING_CHANGES: 'yes' }, {}]) {
			const server = await start(newer, folder, { env }), person = owner(server);
			if (signIn) person.token = signIn;
			const { status } = await person.call('/api/user/me');
			expect(`${what} everybody signs in again, once`, status === (signIn ? 200 : 401), `start ${signIn ? 2 : 1} answers ${status}`);
			if (!signIn) signIn = (await person.signIn()).token;
			const { there, told } = await look_(server, person);
			expect(`${what} only the missing message is missing`, there === left, there);
			expect(`${what} it says so at every start`, told.includes(hole), told || 'nothing');
			await stop(server);
		}
		const note = await readFile(`${folder}/data/wabidb/before-sqlite/about-these-files.txt`, 'utf8');
		expect(`${what} the older files say it too`, note.includes('Wabi does not delete them'), 'they do not');
		await throwAway(folder);
	}
	const again = 'with the file put back after the old version went on';
	for (let turn = 1; turn <= 2; turn++) {
		const server = await start(newer, whole), { there, told } = await look_(server, owner(server));
		expect(`${again} everything is there, and nobody has to do anything`, there === 'true,true,true,true' && !told, `${there} ${told}`);
		await stop(server);
	}
	await throwAway(whole);

	// A start that got no further than to an empty file of the index, because the power went.
	const interrupted = 'after a start that was cut off';
	await write(newest, texts[0]);
	const empty = `${String(Number((await readdir(index(newest))).sort().at(-1).slice(0, 8)) + 1).padStart(8, '0')}.widx`;
	await writeFile(`${index(newest)}/${empty}`, '');
	await write(newest, texts[1]);
	const cut = await copyHome(newest, join(root, 'index-cut'));
	await rm(`${cut}/data/wabidb/projections`, { recursive: true });
	for (let turn = 1; turn <= 2; turn++) {
		const server = await start(newer, cut), { there, told } = await look_(server, owner(server));
		expect(`${interrupted} everything is there, and nobody signs in again`, there === 'true,true,false,false', there);
		expect(`${interrupted} it names the empty file`, told.includes(`there is no change in global/commit-index/${empty}`), told || 'nothing');
		if (turn === 1) console.log(`    ${interrupted} the new version says: ${short(told)}`);
		await stop(server);
	}
	await throwAway(cut);

	// The newest file is lost, with more in it than a power cut can hide. The old version gives
	// its number to the next one, so nothing is missing in the names.
	const without = 'without the newest file, after the old version went on';
	await write(newest, ...Array.from({ length: 40 }, (_, turn) => `message ${turn} of a lost evening`));
	const evening = (await readdir(index(newest))).sort().at(-1);
	await rm(`${index(newest)}/${evening}`);
	await rm(`${newest}/data/wabidb/projections`, { recursive: true });
	await write(newest, texts[2]);
	expect(`${without} no name is missing`, (await readdir(index(newest))).sort().at(-1) === evening, evening);
	let signIn;
	for (let turn = 1; turn <= 2; turn++) {
		const server = await start(newer, newest), person = owner(server);
		if (signIn) person.token = signIn;
		const { status } = await person.call('/api/user/me');
		expect(`${without} everybody signs in again, once`, status === (signIn ? 200 : 401), `start ${turn} answers ${status}`);
		signIn ??= (await person.signIn()).token;
		const { there, told } = await look_(server, person);
		expect(`${without} everything else is there`, there === 'true,true,true,false', there);
		expect(`${without} it names a change that is missing`, told.includes('but neither in its index nor in the saved tables'), told || 'nothing');
		if (turn === 1) console.log(`    ${without} the new version says: ${short(told)}`);
		await stop(server);
	}
	await throwAway(newest);
}

// ---------------------------------------------------------------- who owns the server
if (wanted.includes('owner')) {
	const { rehearseOwner } = await import('./owner.mjs');
	await rehearseOwner({ root, older, newer, say, report });
}

// ---------------------------------------------------------------- keys kept outside the data
if (wanted.includes('secrets')) {
	const keys = { WABIDB_ROOT_KEY: newSecret(), WABI_JWT_KEY: newSecret() };
	const home = join(root, 'keys-outside');
	const server = await start(older, home, { env: keys });
	const owner = await new Person('made_up_owner', server).register();
	const room = await owner.post('/api/channels', { name: 'room', channel_type: 'text' });
	await owner.connect(); await owner.enter(room.id ?? room.channel.id);
	const id = await owner.say(room.id ?? room.channel.id, 'kept with a key from outside');
	owner.disconnect(); await stop(server);
	for (const [title, env] of [['with both keys', keys], ['without the sign-in key', { WABIDB_ROOT_KEY: keys.WABIDB_ROOT_KEY }], ['without the root key', { WABI_JWT_KEY: keys.WABI_JWT_KEY }], ['with another root key', { ...keys, WABIDB_ROOT_KEY: newSecret() }], ['with the right keys again', keys]]) {
		// The last one takes the data the wrong key was tried on: that try changed nothing.
		const copy = title === 'with the right keys again' ? join(root, 'keys-try') : await copyHome(home, join(root, 'keys-try'));
		const next = await open(newer, copy, { env });
		const refuses = title !== 'with both keys' && title !== 'with the right keys again';
		expect(`${title} the new version ${refuses ? 'does not start' : 'starts'}`, Boolean(next.refusal) === refuses, next.refusal ?? 'it starts');
		if (next.refusal) { console.log(`    ${title}: does not start: ${next.refusal.slice(-400)}`); report.files[title] = next.refusal.slice(-400); }
		else {
			const same = owner.on(next);
			const signedIn = (await same.call('/api/user/me')).status;
			if (signedIn !== 200) await same.signIn();
			await same.connect();
			const found = (await same.enter(room.id ?? room.channel.id)).some(message => message.id === id);
			same.disconnect(); await stop(next);
			expect(`${title}: signed in, and the message is there`, signedIn === 200 && found, `${signedIn}, ${found}`);
			report.files[title] = `starts; sign-in from before: ${signedIn}; the message is there: ${found}`;
			console.log(`    ${title}: ${report.files[title]}`);
		}
		if (title !== 'with another root key') await throwAway(copy);
	}
	// Older versions take any key and write with it, and such data has two. The last ones before SQLite refuse it.
	const otherKey = { ...keys, WABIDB_ROOT_KEY: newSecret() }, channel = room.id ?? room.channel.id;
	const tried = await copyHome(home, join(root, 'keys-other')), first = await open(older, tried, { env: otherKey });
	const refusesAnotherKey = /not the key of this data/.test(first.refusal ?? '');
	if (first.origin) await stop(first);
	await throwAway(tried);
	if (refusesAnotherKey) {
		report.files['written with two keys'] = 'the old version refuses another key, so there is no such data';
		console.log(`    written with two keys: ${report.files['written with two keys']}`);
	}
	for (const [how, end] of refusesAnotherKey ? [] : [['stopped', stop], ['killed hard', killHard]]) {
		const title = `written with two keys, then ${how}`;
		// It can write with another key only once its state is saved, and it does not save it at every stop: until
		// then it needs the log at the start, and that key does not open the log.
		let mixed, stranger;
		for (let attempt = 0; attempt < 30 && !stranger?.origin; attempt++) {
			if (mixed) { await throwAway(mixed); await stop(await start(older, home, { env: keys })); }
			mixed = await copyHome(home, join(root, 'keys-mixed'));
			stranger = await open(older, mixed, { env: otherKey });
		}
		assert.ok(stranger.origin, `The old version never saved its state: ${stranger.refusal}`);
		const again = owner.on(stranger); await again.signIn(); await again.connect(); await again.enter(channel);
		const later = await again.say(channel, 'written with another key'); again.disconnect(); await end(stranger);
		let next = await open(newer, mixed, { env: keys });
		const refused = next.refusal;
		expect(`${title}: what was never saved needs the other key`, Boolean(refused) || how === 'stopped', 'it starts');
		if (refused) {
			// What came after the last saved state is only in the log, locked with the other key. The way out the
			// page names: start the old version once with that key, stop it, then the new one with the right key.
			expect(`${title}: refused only for what the right key cannot open`, /does not open with the root key/.test(refused), refused);
			await stop(await start(older, mixed, { env: otherKey }));
			next = await open(newer, mixed, { env: keys });
		}
		expect(`${title}: the new version starts`, Boolean(next.origin), next.refusal);
		if (next.origin) {
			const same = owner.on(next); await same.signIn(); await same.connect();
			const there = (await same.enter(channel)).map(message => message.id);
			same.disconnect(); await stop(next);
			expect(`${title}: the messages of both are there`, there.includes(id) && there.includes(later), there.join());
		}
		report.files[title] = refused ? `refused at first; after one start of the old version with the other key: ${next.origin ? 'starts' : 'does not start'}` : 'starts';
		console.log(`    ${title}: ${report.files[title]}`);
		await throwAway(mixed);
	}
}

say('how long the server is closed, in milliseconds:');
for (const [title, ms] of Object.entries(report.closed)) console.log(`    ${String(ms).padStart(7)}  ${title}`);
if (argument('--report')) await writeFile(argument('--report'), JSON.stringify(report, null, '\t'));
say(`${report.findings.length} findings that no document announces. Everything is in ${root}`);
if (report.findings.length) process.exitCode = 1;
